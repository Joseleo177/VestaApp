import { EntityManager, In, IsNull, SelectQueryBuilder } from "typeorm";
import { AppDataSource } from "../config/data-source";
import { Payment, PaymentStatus, PaymentCurrency } from "../models/Payment";
import { Charge, ChargeStatus } from "../models/Charge";
import { PaymentApplication } from "../models/PaymentApplication";
import { PaymentTarget } from "../models/PaymentTarget";
import { Receipt } from "../models/Receipt";
import { BankEntry } from "../models/BankEntry";
import { User } from "../models/User";
import { HttpError } from "../middlewares/error.middleware";
import { amountDue, baseAmount, clearWriteOff } from "./charge.service";
import { PropertyService } from "./property.service";
import { getRateConfig, getRateForDate } from "./exchange-rate.service";
import { RateCurrency } from "../models/ExchangeRateRecord";
import { ReconciliationService, findBankEntryFor, isSamePayment } from "./reconciliation.service";
import { SettingsService } from "./settings.service";
import { paymentModality, ReceiptLine, ReceiptPart } from "./pdf.service";

function normalizeRef(s: string): string {
  return s.trim().replace(/^'+/, "").toLowerCase();
}

const paymentRepo = () => AppDataSource.getRepository(Payment);
const chargeRepo = () => AppDataSource.getRepository(Charge);
const receiptRepo = () => AppDataSource.getRepository(Receipt);

export interface CreatePaymentInput {
  /** Una sola cuota (formulario viejo, import en lote). */
  chargeId?: string;
  /** Varias cuotas pagadas con un mismo pago, p. ej. las de dos departamentos. */
  chargeIds?: string[];
  currency: PaymentCurrency;
  bank: string;
  reference: string;
  paymentDate: string;
  /** Monto real en Bs que el cliente transfirió (para pagos BS). */
  amountBs?: number;
  /**
   * Monto real en EUR (solo pagos en divisas). El formulario nunca lo envía —
   * ahí cada pago salda una cuota completa — pero la carga en lote sí, porque
   * un histórico puede traer un pago en efectivo que cubrió varios meses.
   */
  amountEur?: number;
}

type TxManager = EntityManager;

/** Lo mínimo que necesita `computeApplication`: sirve para una cuota real o simulada. */
export interface ChargeLike {
  amount: number | string;
  /** Monto si se paga en Bs (ver `baseAmount`). */
  bsPrice?: number | string | null;
  moraAmount: number | string;
  amountPaid?: number | string | null;
  dueDate: string;
  status: ChargeStatus;
}

export interface ChargeApplication {
  /** EUR que efectivamente absorbe la cuota. */
  applied: number;
  /** EUR sobrantes, que van al saldo a favor. */
  excess: number;
  amountPaid: number;
  status: ChargeStatus;
}

/**
 * Aritmética pura de aplicar un pago a una cuota. No toca la base de datos, así
 * que la vista previa del import en lote puede simular exactamente lo mismo que
 * hará la confirmación real sin arriesgarse a divergir.
 */
export function computeApplication(
  charge: ChargeLike,
  paidAmount: number,
  currency: PaymentCurrency,
  paymentDate?: string
): ChargeApplication {
  const alreadyPaid = Number(charge.amountPaid ?? 0);

  if (charge.status === ChargeStatus.EXONERATED) {
    return {
      applied: 0,
      excess: paidAmount,
      amountPaid: alreadyPaid,
      status: ChargeStatus.EXONERATED,
    };
  }

  const ref = paymentDate
    ? new Date(paymentDate).setHours(0, 0, 0, 0)
    : new Date().setHours(0, 0, 0, 0);
  const overdueAtPayment = new Date(charge.dueDate).getTime() < ref;
  const moraApplies =
    overdueAtPayment &&
    currency !== PaymentCurrency.DIVISAS &&
    Number(charge.moraAmount) > 0;
  const totalExpected =
    baseAmount(charge, currency) + (moraApplies ? Number(charge.moraAmount) : 0);

  const stillOwed = Math.max(0, Math.round((totalExpected - alreadyPaid) * 100) / 100);
  const applied = Math.min(paidAmount, stillOwed);
  const excess = Math.round(Math.max(0, paidAmount - applied) * 100) / 100;
  const amountPaid = Math.round((alreadyPaid + applied) * 100) / 100;

  return {
    applied,
    excess,
    amountPaid,
    status:
      amountPaid >= totalExpected - 0.01 ? ChargeStatus.PAID : ChargeStatus.PARTIAL,
  };
}

export const CREDIT_MIN = 0.10; // excedente menor a esto se absorbe sin guardar

/** Moneda de tasa de una cuota; las creadas antes del multimoneda son EUR. */
export function chargeRateCurrency(charge: { currency?: RateCurrency | null }): RateCurrency {
  return charge.currency ?? RateCurrency.EUR;
}

export interface PaymentAmounts {
  currency: PaymentCurrency;
  /** Divisas del pago (en Bs: equivalente a la tasa de la cuota destino). */
  amount: number;
  amountBs: number | null;
  paymentDate?: string;
  /**
   * Moneda con que se valora cada cuota en un pago en divisas, si no es la del
   * pago (el saldo a favor: ver `creditPricing`).
   */
  currencyFor?: (charge: { id: string; status: ChargeStatus }) => PaymentCurrency;
}

/**
 * Moneda con que el saldo a favor valora una cuota. El saldo está en divisas,
 * pero una cuota que ya se abonó en Bs se termina al precio en Bs (`bsPrice`
 * y mora si venció). Si no, un abono en Bs que pasa del precio en divisas
 * (p. ej. $217,59 de una cuota de $200 que en Bs cuesta $220) la deja
 * "cubierta" en $ y el saldo no puede cerrar los $2,41 que faltan.
 */
export function creditPricing(charge: { status: ChargeStatus }, paidInBs: boolean): PaymentCurrency {
  return charge.status === ChargeStatus.PARTIAL && paidInBs ? PaymentCurrency.BS : PaymentCurrency.DIVISAS;
}

/** Cuotas (de `ids`) con algún abono confirmado de un pago en Bs (no del saldo a favor). */
async function chargesPaidInBs(manager: TxManager, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await manager
    .createQueryBuilder(PaymentApplication, "a")
    .innerJoin("a.payment", "p")
    .innerJoin("a.charge", "c")
    .select("DISTINCT c.id", "chargeId")
    .where("c.id IN (:...ids)", { ids })
    .andWhere("p.currency = :bs", { bs: PaymentCurrency.BS })
    .andWhere("p.fromCredit = false")
    .andWhere("p.status = :ok", { ok: PaymentStatus.CONFIRMED })
    .getRawMany<{ chargeId: string }>();
  return new Set(rows.map((r) => r.chargeId));
}

export interface Allocation<C> {
  /** Cuotas elegidas que el pago tocó, en orden. */
  steps: { charge: C; app: ChargeApplication }[];
  /** Divisas sobrantes que van al saldo a favor (0 si no supera CREDIT_MIN). */
  credit: number;
}

/**
 * Reparte un pago entre las cuotas que el vecino eligió (`targets`, en orden).
 * Lo que sobre va SIEMPRE al saldo a favor del titular: no se abona solo a
 * otras cuotas abiertas; el vecino decide cuándo usarlo («Pagar con saldo a
 * favor»). No toca la base de datos: la confirmación real y la vista previa
 * del import usan la misma aritmética.
 *
 * Un pago en divisas se reparte en divisas, 1 a 1. Un pago en Bs se reparte en
 * bolívares: cada cuota convierte con la tasa de SU moneda (`rates`), porque el
 * excedente de un pago que salda una cuota a tasa $ vale otra cantidad de
 * divisas en una cuota a tasa €. Lo que sobra se valora a la tasa principal.
 */
export function allocatePayment<C extends ChargeLike & { id: string; currency?: RateCurrency | null }>(
  targets: C[],
  pay: PaymentAmounts,
  rates: Partial<Record<RateCurrency, number>>,
  primary: RateCurrency
): Allocation<C> {
  const steps: Allocation<C>["steps"] = [];
  const queue = targets;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  // La primera cuota elegida siempre se procesa (como con una sola cuota). Las
  // demás elegidas reciben lo que quede, por poco que sea.
  const exhausted = (c: C, available: number) => c !== targets[0] && available <= 0.005;

  const inBs = pay.currency === PaymentCurrency.BS && Number(pay.amountBs) > 0;

  if (!inBs) {
    let remaining = pay.amount;
    for (const charge of queue) {
      if (exhausted(charge, remaining)) break;
      const currency = pay.currencyFor?.(charge) ?? pay.currency;
      const app = computeApplication(charge, remaining, currency, pay.paymentDate);
      steps.push({ charge, app });
      remaining = app.excess;
    }
    return { steps, credit: remaining > CREDIT_MIN ? round2(remaining) : 0 };
  }

  const rateOf = (currency: RateCurrency): number => {
    const r = rates[currency];
    if (!r || r <= 0) throw new HttpError(502, `Falta la tasa ${currency} del ${pay.paymentDate}`);
    return r;
  };

  let remainingBs = Number(pay.amountBs);
  for (const charge of queue) {
    const rate = rateOf(chargeRateCurrency(charge));
    // Redondeado a céntimos: es lo que se guarda en la cuota y en el registro de
    // aplicaciones, y así ambos cuadran al revertir un borrado.
    const available = round2(remainingBs / rate);
    if (exhausted(charge, available)) break;
    const app = computeApplication(charge, available, pay.currency, pay.paymentDate);
    steps.push({ charge, app });
    remainingBs = Math.max(0, remainingBs - app.applied * rate);
  }

  const credit = remainingBs > 0 ? round2(remainingBs / rateOf(primary)) : 0;
  return { steps, credit: credit > CREDIT_MIN ? credit : 0 };
}

/**
 * Tasas para repartir un pago en Bs. La de la moneda con que se registró el pago
 * es la congelada en él; la otra se busca para la fecha del pago, y solo si
 * hay cuotas a esa tasa o es la principal (donde se valora el sobrante).
 */
async function ratesForPayment(
  payment: { exchangeRate?: number | null; rateCurrency?: RateCurrency | null; paymentDate: string },
  charges: { currency?: RateCurrency | null }[],
  primary: RateCurrency
): Promise<Partial<Record<RateCurrency, number>>> {
  const frozenCurrency = payment.rateCurrency ?? RateCurrency.EUR;
  const rates: Partial<Record<RateCurrency, number>> = {};
  if (Number(payment.exchangeRate) > 0) rates[frozenCurrency] = Number(payment.exchangeRate);

  const needed = new Set<RateCurrency>([primary, ...charges.map(chargeRateCurrency)]);
  for (const currency of needed) {
    if (rates[currency]) continue;
    rates[currency] = (await getRateForDate(payment.paymentDate, currency)).rate;
  }
  return rates;
}

/** Cuotas elegidas de un pago, en orden. Los pagos sin `targets` tienen solo `charge`. */
function paymentTargets(payment: Payment): Charge[] {
  if (payment.targets?.length) {
    return [...payment.targets]
      .sort((a, b) => a.position - b.position)
      .map((t) => t.charge)
      .filter((c): c is Charge => !!c);
  }
  return payment.charge ? [payment.charge] : [];
}

export const SETTLED_TARGETS = "CHARGES_ALREADY_SETTLED";
export const RECEIPTS_ISSUED = "RECEIPTS_ISSUED";
/** Motivo con que queda un pago anulado; lo distingue de uno rechazado en revisión. */
export const VOID_PREFIX = "Anulado: ";

/**
 * Un pago cuyas cuotas ya están todas pagadas (o exoneradas) no les abona nada:
 * todo su monto se va al saldo a favor. Casi siempre es la misma
 * transferencia registrada dos veces, así que el admin tiene que confirmarlo a
 * sabiendas. Un segundo abono a una cuota que sigue parcial pasa sin preguntar.
 */
function assertTargetsOpen(payment: Payment, allowSettled: boolean): void {
  if (allowSettled) return;
  const targets = paymentTargets(payment);
  const closed = (c: Charge) =>
    c.status === ChargeStatus.PAID || c.status === ChargeStatus.EXONERATED;
  if (targets.length === 0 || !targets.every(closed)) return;

  const several = targets.length > 1;
  // Algunas descripciones ya traen el período ("Cuota de asociación 2026-07").
  const which = targets
    .map((c) => (c.description.includes(c.period) ? c.description : `${c.description} ${c.period}`))
    .join(", ");
  throw new HttpError(
    409,
    `${several ? "Las cuotas de este pago ya están pagadas" : "La cuota de este pago ya está pagada"} ` +
      `(${which}). Si lo confirmas, el monto irá al saldo a favor del titular. ` +
      "Si es la misma transferencia registrada dos veces, recházalo.",
    SETTLED_TARGETS
  );
}

/**
 * Aplica un pago confirmado: salda las cuotas elegidas y deja el sobrante como
 * saldo a favor del titular (nunca lo abona solo a otras cuotas). Registra
 * cuánto aportó a cada cuota (`PaymentApplication`) y al saldo a favor
 * (`creditAmount`) para poder revertirlo exacto.
 * Devuelve las cuotas que este pago dejó PAID, en orden.
 * Requiere `payment.targets.charge`, `payment.charge` y `payment.property.owner`.
 */
async function settlePayment(manager: TxManager, payment: Payment): Promise<Charge[]> {
  const targets = paymentTargets(payment);
  if (targets.length === 0) return [];
  const ownerId = payment.property?.owner?.id;

  const { primary } = await getRateConfig();
  const rates =
    payment.currency === PaymentCurrency.BS
      ? await ratesForPayment(payment, targets, primary)
      : {};
  // El saldo a favor termina al precio en Bs las cuotas que ya se abonaron en Bs.
  const paidInBs = payment.fromCredit ? await chargesPaidInBs(manager, targets.map((c) => c.id)) : null;

  const { steps, credit } = allocatePayment(
    targets,
    {
      currency: payment.currency,
      amount: Number(payment.amount),
      amountBs: payment.amountBs != null ? Number(payment.amountBs) : null,
      paymentDate: payment.paymentDate,
      currencyFor: paidInBs ? (c) => creditPricing(c, paidInBs.has(c.id)) : undefined,
    },
    rates,
    primary
  );

  const settled: Charge[] = [];
  for (const { charge, app } of steps) {
    if (charge.status === ChargeStatus.EXONERATED) continue;
    const wasPaid = charge.status === ChargeStatus.PAID;
    charge.amountPaid = app.amountPaid;
    charge.status = app.status;
    await manager.save(Charge, charge);
    if (app.applied > 0) {
      await manager.save(
        PaymentApplication,
        manager.create(PaymentApplication, { payment, charge, amount: app.applied })
      );
    }
    if (!wasPaid && charge.status === ChargeStatus.PAID) settled.push(charge);
  }

  // Sin titular no hay a quién abonar el sobrante: se pierde, como antes.
  payment.creditAmount = ownerId ? credit : 0;
  if (credit > 0 && ownerId) {
    const user = await manager.findOneBy(User, { id: ownerId });
    if (user) {
      user.creditBalance = Math.round((Number(user.creditBalance ?? 0) + credit) * 100) / 100;
      await manager.save(User, user);
    }
  }
  await manager.save(Payment, payment);

  return settled;
}

/**
 * Un pago emite UN recibo con todas las cuotas elegidas que dejó saldadas,
 * aunque sean de departamentos distintos. Un pago
 * que no salda ninguna —un abono parcial— no emite recibo, como siempre.
 */
async function issueReceipt(
  manager: TxManager,
  payment: Payment,
  settled: Charge[],
  adminId: string | null
): Promise<Receipt | null> {
  if (settled.length === 0) return null;
  const prefix = await SettingsService.get("receipt_prefix");
  const num = await SettingsService.nextReceiptNumber();
  const receipt = await manager.save(
    manager.create(Receipt, {
      payment,
      charge: settled[0],
      receiptNumber: `${prefix}-${String(num).padStart(8, "0")}`,
      issuedBy: { id: adminId } as User,
    })
  );
  for (const charge of settled) {
    charge.coveringReceipt = receipt;
    await manager.save(Charge, charge);
  }
  return receipt;
}

import { UserRole } from "../models/User";

/** Campos de cuota que usan las listas de pagos: etiqueta, concepto y orden. */
const chargeListFields = (charge: string, property: string) => [
  `${charge}.id`, `${charge}.period`, `${charge}.description`, `${charge}.dueDate`,
  `${property}.id`, `${property}.code`,
];

/**
 * Listas de pagos (la del admin y el historial del vecino). Con `find`, las
 * relaciones eager arrastraban en cada pago y en cada cuota la propiedad con
 * torre, titular y autorizado completos (~5 KB por pago) en 13 consultas en
 * serie. Aquí va una consulta con lo de uno a uno y solo los campos que la
 * pantalla usa, y luego las tres colecciones en paralelo. El QueryBuilder no
 * carga relaciones eager, así que no se cuela nada más.
 */
async function loadPaymentList(
  filter: (qb: SelectQueryBuilder<Payment>) => void
): Promise<Payment[]> {
  const qb = paymentRepo()
    .createQueryBuilder("p")
    .leftJoin("p.property", "prop")
    .leftJoin("p.submittedBy", "sub")
    .leftJoin("p.charge", "ch")
    .leftJoin("ch.property", "chp")
    .select("p")
    .addSelect(["prop.id", "prop.code", "sub.id", "sub.fullName", "sub.cedula", "sub.cedulaTipo", ...chargeListFields("ch", "chp")])
    .orderBy("p.createdAt", "DESC");
  filter(qb);
  const payments = await qb.getMany();
  if (payments.length === 0) return payments;

  const ids = payments.map((p) => p.id);
  // Cada colección con la cuota que toca (y su departamento, para la etiqueta).
  const children = <T extends { payment?: Payment }>(entity: new () => T, fields: string[]) =>
    AppDataSource.getRepository<T>(entity)
      .createQueryBuilder("x")
      .innerJoin("x.payment", "xp")
      .leftJoin("x.charge", "c")
      .leftJoin("c.property", "cp")
      .select(["x.id", ...fields, "xp.id", ...chargeListFields("c", "cp")])
      .where("xp.id IN (:...ids)", { ids })
      .getMany();
  const [applications, targets, receipts] = await Promise.all([
    children(PaymentApplication, ["x.amount"]),
    children(PaymentTarget, ["x.position"]),
    // Solo para pagos antiguos sin aplicaciones: sus recibos dicen qué saldaron.
    children(Receipt, ["x.receiptNumber", "x.voidedAt"]),
  ]);

  const group = <T extends { payment?: Payment }>(rows: T[]) => {
    const map = new Map<string, T[]>();
    for (const row of rows) {
      const key = row.payment!.id;
      delete row.payment; // el pago ya es el padre: no se repite en el JSON
      map.set(key, [...(map.get(key) ?? []), row]);
    }
    return map;
  };
  const appsBy = group(applications);
  const targetsBy = group(targets);
  const receiptsBy = group(receipts);
  for (const p of payments) {
    p.applications = appsBy.get(p.id) ?? [];
    p.targets = targetsBy.get(p.id) ?? [];
    p.receipts = receiptsBy.get(p.id) ?? [];
  }
  return payments;
}

/** Tope de cuotas por pago: sobra para dos departamentos con meses atrasados. */
const MAX_CHARGES_PER_PAYMENT = 36;

export const PaymentService = {
  async create(userId: string, input: CreatePaymentInput, userRole?: UserRole): Promise<Payment> {
    const ids = [...new Set(input.chargeIds?.length ? input.chargeIds : input.chargeId ? [input.chargeId] : [])];
    if (ids.length === 0) throw new HttpError(400, "Selecciona al menos una cuota");
    if (ids.length > MAX_CHARGES_PER_PAYMENT) {
      throw new HttpError(400, `Un pago puede cubrir hasta ${MAX_CHARGES_PER_PAYMENT} cuotas`);
    }

    // El vecino registra solo los últimos 6 dígitos de la referencia de su
    // transferencia; la conciliación los casa por sufijo con la del banco.
    // El admin y la carga en lote (sin rol) pueden seguir usando la completa.
    input.reference = (input.reference ?? "").trim();
    const byResident = userRole !== undefined && userRole !== UserRole.ADMIN;
    if (byResident && input.bank !== "Efectivo" && !/^\d{6}$/.test(input.reference)) {
      throw new HttpError(400, "La referencia debe ser los últimos 6 dígitos de la transferencia");
    }

    const found = await chargeRepo().find({
      where: { id: In(ids) },
      relations: { property: { owner: true, authorized: true } },
    });
    if (found.length !== ids.length) throw new HttpError(404, "Cuota no encontrada");

    // Se saldan de la más antigua a la más nueva: si el monto no alcanza, queda
    // abierta la más reciente.
    const charges = found.sort(
      (a, b) =>
        String(a.dueDate).localeCompare(String(b.dueDate)) ||
        a.period.localeCompare(b.period) ||
        a.description.localeCompare(b.description)
    );

    for (const charge of charges) {
      // Puede pagar el titular o el autorizado del departamento, o un administrador
      const canPay =
        userRole === UserRole.ADMIN ||
        charge.property.owner?.id === userId ||
        charge.property.authorized?.id === userId;
      if (!canPay) {
        throw new HttpError(403, "No puedes pagar la cuota de otra propiedad");
      }
      const label = charges.length > 1 ? ` (${charge.property.code} · ${charge.period})` : "";
      if (charge.status === ChargeStatus.PAID) {
        throw new HttpError(409, `Esta cuota ya está pagada${label}`);
      }
      if (charge.status === ChargeStatus.EXONERATED) {
        throw new HttpError(409, `Esta cuota fue exonerada${label}`);
      }
    }
    const charge = charges[0];

    // Evitar registro duplicado: misma referencia bancaria ya existe (PENDING o
    // CONFIRMED), o una que la contiene como sufijo el mismo día — la misma
    // transferencia registrada una vez completa y otra con los últimos dígitos.
    // Se omite para pagos en efectivo (referencia vacía).
    if (input.reference && input.reference.trim().length > 0) {
      const open = [PaymentStatus.PENDING, PaymentStatus.CONFIRMED];
      const candidates = await paymentRepo().find({
        where: [
          { reference: input.reference, status: In(open) },
          { paymentDate: input.paymentDate, status: In(open) },
        ],
      });
      const duplicate = candidates.find((p) => isSamePayment(p, input));
      if (duplicate) {
        const exact = normalizeRef(duplicate.reference) === normalizeRef(input.reference);
        throw new HttpError(
          409,
          (exact
            ? "Ya existe un pago registrado con esa referencia bancaria. "
            : `Ya existe un pago del mismo día con la referencia ${duplicate.reference}, ` +
              "que termina igual: parece la misma transferencia. ") +
            "Si crees que es un error, contacta al administrador."
        );
      }
    }

    // Para cuotas PARTIAL, amountDue ya devuelve el saldo restante.
    // Se usa la fecha del pago del cliente para decidir si la mora aplica.
    const dues = charges.map((c) => amountDue(c, input.currency, input.paymentDate));
    const round2 = (n: number) => Math.round(n * 100) / 100;
    let amount = round2(dues.reduce((a, b) => a + b, 0));

    let exchangeRate: number | null = null;
    let rateCurrency: RateCurrency | null = null;
    let amountBs: number | null = null;
    if (input.currency === PaymentCurrency.BS) {
      // Cada cuota se convierte con la tasa de SU moneda en la fecha del pago.
      // La que se congela en el pago es la de la primera cuota.
      const rates = new Map<RateCurrency, number>();
      for (const c of charges) {
        const cur = chargeRateCurrency(c);
        if (!rates.has(cur)) rates.set(cur, (await getRateForDate(input.paymentDate, cur)).rate);
      }
      const rateOf = (c: Charge) => rates.get(chargeRateCurrency(c))!;
      rateCurrency = chargeRateCurrency(charge);
      exchangeRate = rateOf(charge);

      if (input.amountBs && input.amountBs > 0) {
        // Usar el monto real que el cliente transfirió; recalcular divisas desde Bs
        // cuota por cuota, y lo que sobre a la tasa de la primera.
        amountBs = round2(input.amountBs);
        let remainingBs = amountBs;
        let divisas = 0;
        charges.forEach((c, i) => {
          const covered = Math.min(dues[i], remainingBs / rateOf(c));
          divisas += covered;
          remainingBs = Math.max(0, remainingBs - covered * rateOf(c));
        });
        amount = round2(divisas + remainingBs / exchangeRate);
      } else {
        amountBs = round2(charges.reduce((sum, c, i) => sum + dues[i] * rateOf(c), 0));
      }
    } else if (input.amountEur && input.amountEur > 0) {
      amount = round2(input.amountEur);
    }

    const payment = paymentRepo().create({
      property: charge.property,
      submittedBy: { id: userId } as User,
      charge,
      amount,
      currency: input.currency,
      exchangeRate,
      rateCurrency,
      amountBs,
      bank: input.bank,
      reference: input.reference,
      paymentDate: input.paymentDate,
      status: PaymentStatus.PENDING,
      // Con una sola cuota no hace falta: `charge` ya la dice.
      targets:
        charges.length > 1
          ? charges.map((c, position) => ({ charge: c, position }) as PaymentTarget)
          : [],
    });

    const saved = await paymentRepo().save(payment);
    await ReconciliationService.tryAutoConfirm(saved);
    return PaymentService.getById(saved.id);
  },

  /**
   * Paga cuotas con el saldo a favor del titular. Queda como un pago en divisas
   * ya confirmado (sin mora, como cualquier pago en $; salvo las cuotas ya
   * abonadas en Bs, que se terminan al precio en Bs: `creditPricing`), con sus aplicaciones y
   * su recibo si cierra alguna cuota, para que se pueda revertir igual que los
   * demás. Usa lo que alcance del saldo, sin pasar de lo que deben las cuotas.
   */
  async applyCredit(userId: string, chargeIds: string[], userRole?: UserRole): Promise<Payment> {
    const ids = [...new Set(chargeIds)];
    if (ids.length === 0) throw new HttpError(400, "Selecciona al menos una cuota");
    if (ids.length > MAX_CHARGES_PER_PAYMENT) {
      throw new HttpError(400, `Un pago puede cubrir hasta ${MAX_CHARGES_PER_PAYMENT} cuotas`);
    }
    const isAdmin = userRole === UserRole.ADMIN;
    // La fecha del pago es la de hoy en Venezuela, no la del servidor en UTC.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Caracas" }).format(new Date());

    const paymentId = await AppDataSource.transaction(async (manager) => {
      const found = await manager.find(Charge, {
        where: { id: In(ids) },
        relations: { property: { owner: true, authorized: true } },
      });
      if (found.length !== ids.length) throw new HttpError(404, "Cuota no encontrada");
      const charges = found.sort(
        (a, b) =>
          String(a.dueDate).localeCompare(String(b.dueDate)) ||
          a.period.localeCompare(b.period) ||
          a.description.localeCompare(b.description)
      );

      for (const c of charges) {
        const canPay =
          isAdmin || c.property.owner?.id === userId || c.property.authorized?.id === userId;
        if (!canPay) throw new HttpError(403, "No puedes pagar la cuota de otra propiedad");
        if (c.status !== ChargeStatus.PENDING && c.status !== ChargeStatus.PARTIAL) {
          throw new HttpError(409, `La cuota de ${c.period} no tiene nada por pagar`);
        }
      }
      // El saldo es de un titular: no se usa para pagar cuotas de otro.
      const ownerIds = new Set(charges.map((c) => c.property.owner?.id ?? null));
      const ownerId = charges[0].property.owner?.id;
      if (!ownerId || ownerIds.size > 1) {
        throw new HttpError(409, "El saldo a favor solo paga cuotas de departamentos del mismo titular");
      }

      // Una cuota con un pago en revisión podría quedar pagada dos veces.
      const inReview = await manager
        .createQueryBuilder(Payment, "p")
        .where("p.status = :pending", { pending: PaymentStatus.PENDING })
        .andWhere(
          "(p.charge_id IN (:...ids) OR p.id IN (SELECT t.payment_id FROM payment_targets t WHERE t.charge_id IN (:...ids)))",
          { ids }
        )
        .getCount();
      if (inReview > 0) {
        throw new HttpError(409, "Una de las cuotas tiene un pago en revisión: espera a que se confirme o rechace");
      }

      // Bloqueado hasta terminar: dos usos simultáneos no gastan el mismo saldo.
      const owner = await manager.findOne(User, {
        where: { id: ownerId },
        lock: { mode: "pessimistic_write" },
      });
      const credit = Number(owner?.creditBalance ?? 0);
      if (!owner || credit <= 0.005) throw new HttpError(409, "No hay saldo a favor disponible");

      const round2 = (n: number) => Math.round(n * 100) / 100;
      // Misma valoración que hará settlePayment (ver `creditPricing`).
      const paidInBs = await chargesPaidInBs(manager, ids);
      const owed = round2(
        charges.reduce((sum, c) => sum + amountDue(c, creditPricing(c, paidInBs.has(c.id)), today), 0)
      );
      const amount = round2(Math.min(credit, owed));
      if (amount <= 0) throw new HttpError(409, "Las cuotas elegidas no tienen saldo pendiente");

      const payment = await manager.save(
        manager.create(Payment, {
          property: charges[0].property,
          submittedBy: { id: userId } as User,
          charge: charges[0],
          amount,
          currency: PaymentCurrency.DIVISAS,
          bank: "Saldo a favor",
          reference: "",
          paymentDate: today,
          status: PaymentStatus.CONFIRMED,
          reviewedBy: isAdmin ? ({ id: userId } as User) : undefined,
          reviewedAt: new Date(),
          fromCredit: true,
          targets:
            charges.length > 1
              ? charges.map((c, position) => ({ charge: c, position }) as PaymentTarget)
              : [],
        })
      );

      // No sobra nada (el monto no pasa de lo que se debe), así que el reparto
      // no devuelve saldo a favor: solo abona y, si cierra cuotas, emite recibo.
      const settled = await settlePayment(manager, payment);
      await issueReceipt(manager, payment, settled, isAdmin ? userId : null);

      owner.creditBalance = round2(credit - amount);
      await manager.save(User, owner);
      return payment.id;
    });

    return PaymentService.getById(paymentId);
  },

  /**
   * Deshace un uso del saldo a favor (aplicado sin querer o a la cuota que no
   * era): lo abonado vuelve al saldo del titular y las cuotas quedan como
   * estaban. Si llegó a cerrar alguna cuota, su recibo queda anulado. El admin
   * puede deshacer cualquiera; el vecino, solo los que hizo él.
   */
  async undoCredit(
    paymentId: string,
    userId: string,
    userRole?: UserRole
  ): Promise<{ voided: string[]; reissued: string[] } | null> {
    const payment = await paymentRepo().findOne({
      where: { id: paymentId },
      relations: { submittedBy: true },
    });
    if (!payment || !payment.fromCredit) throw new HttpError(404, "Pago con saldo a favor no encontrado");
    if (payment.status !== PaymentStatus.CONFIRMED) {
      throw new HttpError(409, "Este uso del saldo a favor ya se deshizo");
    }
    const isAdmin = userRole === UserRole.ADMIN;
    if (!isAdmin && payment.submittedBy?.id !== userId) {
      throw new HttpError(403, "Solo puedes deshacer el saldo a favor que aplicaste tú");
    }
    return PaymentService.delete(paymentId, {
      voidReason: "Se quitó el saldo a favor aplicado",
      adminId: isAdmin ? userId : null,
    });
  },

  /**
   * Historial de las unidades que el usuario gestiona (como titular o como
   * autorizado), no solo de los pagos que él mismo registró: titular y
   * autorizado ven el mismo movimiento del departamento.
   */
  async listForUser(userId: string): Promise<Payment[]> {
    const propertyIds = await PropertyService.accessiblePropertyIds(userId);
    if (propertyIds.length === 0) return [];
    return loadPaymentList((qb) => qb.where("prop.id IN (:...propertyIds)", { propertyIds }));
  },

  async listPending(): Promise<Payment[]> {
    return paymentRepo().find({
      where: { status: PaymentStatus.PENDING },
      order: { createdAt: "ASC" },
      // El admin ve todas las cuotas que el vecino eligió pagar.
      relations: { targets: { charge: true } },
    });
  },

  async listAll(status?: PaymentStatus): Promise<Payment[]> {
    return loadPaymentList((qb) => {
      if (status) qb.where("p.status = :status", { status });
    });
  },

  async getById(id: string): Promise<Payment> {
    const payment = await paymentRepo().findOne({
      where: { id },
      relations: { receipts: true, targets: { charge: true } },
    });
    if (!payment) throw new HttpError(404, "Pago no encontrado");
    return payment;
  },

  /**
   * Confirma un pago usando el monto registrado por el cliente. Si todas sus
   * cuotas ya están pagadas se niega salvo `allowSettled` (ver `assertTargetsOpen`);
   * la conciliación automática nunca lo pasa, así que esos pagos quedan en revisión.
   */
  async confirm(
    paymentId: string,
    adminId: string | null,
    opts: { allowSettled?: boolean } = {}
  ): Promise<Receipt | null> {
    const receipt = await AppDataSource.transaction(async (manager) => {
      const payment = await manager.findOne(Payment, {
        where: { id: paymentId },
        relations: { receipts: true, charge: true, targets: { charge: true }, property: { owner: true } },
      });
      if (!payment) throw new HttpError(404, "Pago no encontrado");
      if (payment.status === PaymentStatus.CONFIRMED) {
        throw new HttpError(409, "El pago ya fue confirmado");
      }
      assertTargetsOpen(payment, !!opts.allowSettled);

      payment.status = PaymentStatus.CONFIRMED;
      if (adminId) payment.reviewedBy = { id: adminId } as User;
      payment.reviewedAt = new Date();
      payment.rejectReason = undefined;
      await manager.save(payment);

      const settled = await settlePayment(manager, payment);

      // Marcar la entrada bancaria como casada con este pago (sufijo o exacta).
      const bankEntry = await findBankEntryFor(manager.getRepository(BankEntry), payment, false);
      if (bankEntry) {
        bankEntry.matched = true;
        await manager.save(BankEntry, bankEntry);
      }

      return issueReceipt(manager, payment, settled, adminId);
    });

    return receipt;
  },

  /**
   * Confirma con el monto real del banco (en Bs). Convierte a EUR usando la
   * tasa almacenada en el pago. Usado cuando referencia coincide pero el
   * monto difiere — el admin acepta el abono como válido (puede quedar PARTIAL).
   */
  async confirmPartial(
    paymentId: string,
    bankAmountBs: number,
    adminId: string | null,
    opts: { allowSettled?: boolean } = {}
  ): Promise<Receipt | null> {
    return AppDataSource.transaction(async (manager) => {
      const payment = await manager.findOne(Payment, {
        where: { id: paymentId },
        relations: { receipts: true, charge: true, targets: { charge: true }, property: { owner: true } },
      });
      if (!payment) throw new HttpError(404, "Pago no encontrado");
      if (payment.status === PaymentStatus.CONFIRMED) {
        throw new HttpError(409, "El pago ya fue confirmado");
      }
      assertTargetsOpen(payment, !!opts.allowSettled);

      // Convertir monto banco (Bs) a divisas usando la tasa que tenía el pago.
      // Si el pago era en divisas, el monto se trata directamente como divisas.
      let divisasAmount: number;
      if (payment.currency === PaymentCurrency.BS && Number(payment.exchangeRate) > 0) {
        divisasAmount = Math.round((bankAmountBs / Number(payment.exchangeRate)) * 100) / 100;
        payment.amountBs = Math.round(bankAmountBs * 100) / 100;
      } else {
        divisasAmount = Math.round(bankAmountBs * 100) / 100;
      }
      payment.amount = divisasAmount;
      payment.status = PaymentStatus.CONFIRMED;
      if (adminId) payment.reviewedBy = { id: adminId } as User;
      payment.reviewedAt = new Date();
      payment.rejectReason = undefined;
      await manager.save(payment);

      // Marcar entrada bancaria como casada (sufijo o exacta).
      const bankEntryP = await findBankEntryFor(manager.getRepository(BankEntry), payment, false);
      if (bankEntryP) {
        bankEntryP.matched = true;
        await manager.save(BankEntry, bankEntryP);
      }

      const settled = await settlePayment(manager, payment);

      return issueReceipt(manager, payment, settled, adminId);
    });
  },

  async reject(paymentId: string, adminId: string, reason: string): Promise<Payment> {
    const payment = await this.getById(paymentId);
    if (payment.status === PaymentStatus.CONFIRMED) {
      throw new HttpError(409, "No se puede rechazar un pago confirmado");
    }
    payment.status = PaymentStatus.REJECTED;
    payment.reviewedBy = { id: adminId } as User;
    payment.reviewedAt = new Date();
    payment.rejectReason = reason;
    return paymentRepo().save(payment);
  },

  /**
   * Elimina un pago. Si estaba confirmado, devuelve a cada cuota exactamente lo
   * que este pago le había aportado (ver `PaymentApplication`) y ajusta el saldo
   * a favor con el remanente.
   *
   * Un recibo emitido no se borra. Si alguna cuota que el pago tocó tiene
   * recibo, se exige `voidReason`: esos recibos quedan anulados, a las cuotas
   * que siguen pagadas por otro pago se les emite uno nuevo, y el pago se
   * conserva como rechazado ("Anulado: …") para que sus recibos anulados sigan
   * teniendo a qué referirse. Devuelve los números anulados y reemitidos, o
   * null si el pago se borró sin tocar recibos.
   */
  async delete(
    paymentId: string,
    opts: { voidReason?: string; adminId?: string | null } = {}
  ): Promise<{ voided: string[]; reissued: string[] } | null> {
    return AppDataSource.transaction(async (manager) => {
      const payment = await manager.findOne(Payment, {
        where: { id: paymentId },
        relations: { charge: true, receipts: { charge: true }, property: { owner: true } },
      });
      if (!payment) throw new HttpError(404, "Pago no encontrado");

      const confirmed = payment.status === PaymentStatus.CONFIRMED;
      const activeReceipts = (payment.receipts ?? []).filter((r) => !r.voidedAt);
      const annulled =
        payment.status === PaymentStatus.REJECTED && !!payment.rejectReason?.startsWith(VOID_PREFIX);
      if (annulled || (!confirmed && payment.receipts?.length)) {
        throw new HttpError(
          409,
          "Este pago fue anulado: se conserva como registro de la anulación y sus recibos"
        );
      }

      const applications = confirmed
        ? await manager.find(PaymentApplication, {
            where: { payment: { id: payment.id } },
            relations: { charge: true },
          })
        : [];

      // Cuotas que el borrado va a reabrir y los recibos vigentes que las
      // amparan (del propio pago o de otro que las terminó de pagar).
      const touchedIds = [
        ...new Set(
          applications.length
            ? applications.map((a) => a.charge.id)
            : confirmed
            ? [payment.charge?.id, ...activeReceipts.map((r) => r.charge?.id)]
            : []
        ),
      ].filter((id): id is string => !!id);
      const touched = touchedIds.length
        ? await manager.find(Charge, {
            where: { id: In(touchedIds) },
            relations: { coveringReceipt: { payment: true } },
          })
        : [];
      const affected = new Map<string, Receipt>(activeReceipts.map((r) => [r.id, r]));
      for (const c of touched) {
        const r = c.coveringReceipt;
        if (r && !r.voidedAt) affected.set(r.id, r);
      }

      // Un pago con recibos ya anulados (de una anulación anterior) tampoco se
      // borra: se anula, para no perder el registro de esos recibos.
      const voiding = affected.size > 0 || activeReceipts.length !== (payment.receipts?.length ?? 0);
      const reason = (opts.voidReason ?? "").trim();
      if (voiding && reason.length < 5) {
        const numbers = [...affected.values()].map((r) => r.receiptNumber).join(", ");
        throw new HttpError(
          409,
          `Este pago tocó cuotas con recibo emitido${numbers ? ` (${numbers})` : ""}. ` +
            "Un recibo no se borra: indica el motivo y quedará anulado.",
          RECEIPTS_ISSUED
        );
      }

      // Qué cuotas amparaba cada recibo afectado, para reemitir a las que sigan
      // pagadas. Luego se sueltan ANTES de revertir estados.
      const coveredBy = new Map<string, string[]>();
      if (affected.size > 0) {
        const receiptIds = [...affected.keys()];
        const covered = await manager.find(Charge, {
          where: { coveringReceipt: { id: In(receiptIds) } },
          relations: { coveringReceipt: true },
        });
        for (const c of covered) {
          const rid = c.coveringReceipt!.id;
          coveredBy.set(rid, [...(coveredBy.get(rid) ?? []), c.id]);
        }
        await manager
          .createQueryBuilder()
          .update(Charge)
          .set({ coveringReceipt: null })
          .where("receipt_id IN (:...receiptIds)", { receiptIds })
          .execute();
      }

      if (confirmed) {
        // Se devuelve SOLO lo que este pago aportó a cada cuota, según el
        // registro de aplicaciones. Antes se recorrían todas las cuotas del
        // titular restando a ojo, y el borrado le quitaba el dinero a cuotas
        // que había saldado otro pago distinto.
        let reverted = 0;

        if (applications.length > 0) {
          for (const app of applications) {
            const charge = app.charge;
            const amount = Number(app.amount);
            charge.amountPaid = Math.max(
              0,
              Math.round((Number(charge.amountPaid) - amount) * 100) / 100
            );
            charge.status =
              charge.amountPaid > CREDIT_MIN ? ChargeStatus.PARTIAL : ChargeStatus.PENDING;
            // La condonación se decidió sobre este abono: sin él ya no aplica.
            if (Number(charge.writeOffAmount) > 0) clearWriteOff(charge);
            await manager.save(Charge, charge);
            reverted = Math.round((reverted + amount) * 100) / 100;
          }
        } else if (payment.charge) {
          // Pagos confirmados antes de que existiera el registro: se revierte la
          // cuota directa y, de la cascada, solo las cuotas que este pago cerró
          // (las que tienen recibo suyo). Puede quedarse corto con abonos
          // parciales antiguos, pero nunca toca cuotas de otro pago.
          const charge = payment.charge;
          const ref = payment.paymentDate
            ? new Date(payment.paymentDate).setHours(0, 0, 0, 0)
            : new Date().setHours(0, 0, 0, 0);
          const overdueAtPayment = new Date(charge.dueDate).getTime() < ref;
          const moraApplies =
            overdueAtPayment &&
            payment.currency !== PaymentCurrency.DIVISAS &&
            Number(charge.moraAmount) > 0;
          const totalExpected =
            baseAmount(charge, payment.currency) + (moraApplies ? Number(charge.moraAmount) : 0);

          const directApplied = Math.min(Number(payment.amount), totalExpected);
          charge.amountPaid = Math.max(
            0,
            Math.round((Number(charge.amountPaid) - directApplied) * 100) / 100
          );
          charge.status =
            charge.amountPaid > CREDIT_MIN ? ChargeStatus.PARTIAL : ChargeStatus.PENDING;
          if (Number(charge.writeOffAmount) > 0) clearWriteOff(charge);
          await manager.save(Charge, charge);
          reverted = directApplied;

          let remaining = Math.round(Math.max(0, Number(payment.amount) - directApplied) * 100) / 100;
          for (const receipt of activeReceipts) {
            if (remaining <= CREDIT_MIN) break;
            const cc = await manager.findOne(Charge, { where: { id: receipt.charge?.id } });
            if (!cc || cc.id === charge.id) continue;
            const toReverse = Math.min(remaining, Number(cc.amountPaid));
            if (toReverse <= CREDIT_MIN) continue;
            cc.amountPaid = Math.round((Number(cc.amountPaid) - toReverse) * 100) / 100;
            cc.status = cc.amountPaid > CREDIT_MIN ? ChargeStatus.PARTIAL : ChargeStatus.PENDING;
            if (Number(cc.writeOffAmount) > 0) clearWriteOff(cc);
            await manager.save(Charge, cc);
            remaining = Math.round((remaining - toReverse) * 100) / 100;
            reverted = Math.round((reverted + toReverse) * 100) / 100;
          }
        }

        // Lo que el pago no dejó en ninguna cuota había ido al saldo a favor.
        // Los pagos nuevos lo registran; en los anteriores se deduce del monto
        // (entonces todo iba a una sola tasa). Se descuenta con tope en cero: si
        // el titular ya lo gastó en cuotas nuevas, preferimos quedarnos cortos
        // antes que dejarle saldo negativo.
        const toCredit =
          payment.creditAmount != null
            ? Number(payment.creditAmount)
            : Math.round((Number(payment.amount) - reverted) * 100) / 100;
        if (toCredit > CREDIT_MIN && payment.property?.owner?.id) {
          const user = await manager.findOneBy(User, { id: payment.property.owner.id });
          if (user) {
            user.creditBalance = Math.max(
              0,
              Math.round((Number(user.creditBalance) - toCredit) * 100) / 100
            );
            await manager.save(User, user);
          }
        }

        // Un pago con saldo a favor no trajo dinero: lo que aplicó vuelve al saldo.
        if (payment.fromCredit && reverted > 0 && payment.property?.owner?.id) {
          const user = await manager.findOneBy(User, { id: payment.property.owner.id });
          if (user) {
            user.creditBalance = Math.round((Number(user.creditBalance) + reverted) * 100) / 100;
            await manager.save(User, user);
          }
        }
      }

      // Liberar la entrada bancaria que estaba casada con este pago
      if (payment.status === PaymentStatus.CONFIRMED && !payment.fromCredit) {
        const bankEntry = await findBankEntryFor(manager.getRepository(BankEntry), payment, true);
        if (bankEntry) {
          bankEntry.matched = false;
          await manager.save(BankEntry, bankEntry);
        }
      }

      if (!voiding) {
        // Sin recibos de por medio (pendiente, rechazado o abono parcial).
        await manager.remove(Payment, payment);
        return null;
      }

      const now = new Date();
      const voidedBy = opts.adminId ? ({ id: opts.adminId } as User) : null;
      for (const r of affected.values()) {
        r.voidedAt = now;
        r.voidReason = reason;
        r.voidedBy = voidedBy;
        await manager.save(Receipt, r);
      }

      // Un recibo anulado de OTRO pago puede amparar además cuotas que este
      // borrado no tocó y siguen pagadas: se les emite uno nuevo de ese pago.
      const reissued: string[] = [];
      for (const [rid, chargeIds] of coveredBy) {
        const other = affected.get(rid)?.payment;
        if (!other || other.id === payment.id) continue;
        const stillPaid = await manager.find(Charge, {
          where: { id: In(chargeIds), status: ChargeStatus.PAID },
          order: { dueDate: "ASC", period: "ASC", description: "ASC" },
        });
        const fresh = await issueReceipt(manager, other, stillPaid, opts.adminId ?? null);
        if (fresh) reissued.push(fresh.receiptNumber);
      }

      // Ninguna cuota que perdió su recibo puede seguir pagada sin uno. Con
      // pagos antiguos la reversión puede quedarse corta; entonces no se anula
      // nada (la transacción se deshace) y se revisa a mano.
      const detachedIds = [...coveredBy.values()].flat();
      if (detachedIds.length > 0) {
        const orphans = (
          await manager.find(Charge, {
            where: { id: In(detachedIds), status: ChargeStatus.PAID },
            relations: { coveringReceipt: true },
          })
        ).filter((c) => !c.coveringReceipt);
        if (orphans.length > 0) {
          const which = orphans.map((c) => `${c.description} (${c.period})`).join(", ");
          throw new HttpError(
            409,
            `No se puede anular: ${which} quedaría pagada sin recibo. Es un pago antiguo ` +
              "sin registro de aplicaciones; hay que corregirlo a mano."
          );
        }
      }

      // El pago ya no aporta nada: fuera sus aplicaciones. Se conserva, anulado.
      await manager.delete(PaymentApplication, { payment: { id: payment.id } });
      await manager.update(Payment, payment.id, {
        status: PaymentStatus.REJECTED,
        rejectReason: `${VOID_PREFIX}${reason}`,
        reviewedBy: voidedBy ?? undefined,
        reviewedAt: now,
        creditAmount: 0,
      });

      return { voided: [...affected.values()].map((r) => r.receiptNumber), reissued };
    });
  },

  async getReceipt(paymentId: string, requesterId: string, isAdmin: boolean, receiptNumber?: string) {
    // Si se pasa receiptNumber, buscar por número único (más preciso para recibos cascade)
    // Sin número se entrega el vigente; un anulado solo se pide por su número.
    const where = receiptNumber
      ? { receiptNumber }
      : { payment: { id: paymentId }, voidedAt: IsNull() };
    const receipt = await receiptRepo().findOne({
      where,
      relations: {
        payment: {
          submittedBy: true,
          property: { tower: true, owner: true, authorized: true },
          charge: true,
        },
        charge: { property: { tower: true } },
      },
    });
    if (!receipt) throw new HttpError(404, "Recibo no disponible aún");

    // Cuotas que ampara el recibo: todas las que el pago saldó. Los recibos
    // anteriores al cambio amparan una sola (la suya).
    const covered = await chargeRepo().find({
      where: { coveringReceipt: { id: receipt.id } },
      relations: { property: { tower: true, owner: true, authorized: true } },
      order: { dueDate: "ASC", period: "ASC", description: "ASC" },
    });
    // Un recibo anulado cuya cuota se anuló después ya no nombra ninguna: no se
    // le atribuye otra cuota del pago.
    const charges = covered.length
      ? covered
      : [receipt.charge ?? (receipt.voidedAt ? null : receipt.payment.charge)].filter((c): c is Charge => !!c);

    // Lo descarga quien registró el pago, o el titular o el autorizado de
    // cualquiera de los departamentos que ampara.
    const properties = [receipt.payment.property, ...charges.map((c) => c.property)];
    const allowed =
      receipt.payment.submittedBy?.id === requesterId ||
      properties.some((p) => p?.owner?.id === requesterId || p?.authorized?.id === requesterId);
    if (!isAdmin && !allowed) {
      throw new HttpError(403, "No autorizado");
    }

    // En pagos en Bs cada cuota se valora a la tasa de su moneda: la congelada
    // en el pago o, para la otra moneda, la de la fecha del pago.
    const p = receipt.payment;
    const rates = new Map<RateCurrency, number>();
    if (p.currency === PaymentCurrency.BS && Number(p.exchangeRate) > 0) {
      rates.set(p.rateCurrency ?? RateCurrency.EUR, Number(p.exchangeRate));
    }
    // Todo lo que entró a cada cuota (abonos, saldo a favor y el pago que la
    // cerró), para que el recibo diga de dónde salió el dinero. Un recibo
    // anulado ya no tiene aplicaciones vigentes: sale como se emitió.
    const apps =
      charges.length && !receipt.voidedAt
        ? await AppDataSource.getRepository(PaymentApplication).find({
            where: { charge: { id: In(charges.map((c) => c.id)) } },
            relations: { payment: true, charge: true },
            order: { createdAt: "ASC" },
          })
        : [];
    // Tasa de un pago en Bs para la moneda de una cuota: la congelada en el
    // pago o, si es la otra moneda, la de su fecha.
    const rateCache = new Map<string, number>();
    const rateFor = async (pay: Payment, cur: RateCurrency): Promise<number | null> => {
      if (pay.currency !== PaymentCurrency.BS) return null;
      if ((pay.rateCurrency ?? RateCurrency.EUR) === cur && Number(pay.exchangeRate) > 0) return Number(pay.exchangeRate);
      const key = `${pay.paymentDate}|${cur}`;
      if (!rateCache.has(key)) {
        rateCache.set(key, await getRateForDate(pay.paymentDate, cur).then((r) => r.rate, () => 0));
      }
      return rateCache.get(key) || null;
    };

    const lines: ReceiptLine[] = [];
    for (const charge of charges) {
      let bsRate: number | null = null;
      const cur = chargeRateCurrency(charge);
      if (p.currency === PaymentCurrency.BS) {
        // Sin tasa de esa fecha el recibo sale solo en divisas, no con la de hoy.
        if (!rates.has(cur)) {
          rates.set(cur, await getRateForDate(p.paymentDate, cur).then((r) => r.rate, () => 0));
        }
        bsRate = rates.get(cur) || null;
      }
      const parts: ReceiptPart[] = [];
      for (const a of apps.filter((x) => x.charge.id === charge.id)) {
        const pay = a.payment;
        const amount = Math.round(Number(a.amount) * 100) / 100;
        const rate = await rateFor(pay, cur);
        let bs = rate ? Math.round(amount * rate * 100) / 100 : null;
        // Si la diferencia con lo transferido es solo redondeo, van los Bs reales.
        if (bs != null && rate && pay.amountBs != null && Math.abs(bs - Number(pay.amountBs)) <= rate * 0.005 + 0.01) {
          bs = Number(pay.amountBs);
        }
        parts.push({
          paymentId: pay.id,
          modality: paymentModality(pay),
          paymentDate: pay.paymentDate,
          reference: pay.fromCredit ? null : pay.reference || null,
          amount,
          bs,
          rate,
          paidInDivisas: pay.currency === PaymentCurrency.DIVISAS && !pay.fromCredit,
        });
      }
      lines.push({ charge, bsRate, parts });
    }
    return { receipt, lines };
  },
};
