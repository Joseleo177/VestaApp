import { EntityManager, In, IsNull } from "typeorm";
import { AppDataSource } from "../config/data-source";
import { Charge, ChargeStatus, ChargeType } from "../models/Charge";
import { Property } from "../models/Property";
import { PaymentCurrency } from "../models/Payment";
import { RateCurrency, isRateCurrency } from "../models/ExchangeRateRecord";
import { HttpError } from "../middlewares/error.middleware";
import { CREDIT_MIN, VOID_PREFIX } from "./payment.service";
import { Payment, PaymentStatus } from "../models/Payment";
import { PaymentTarget } from "../models/PaymentTarget";
import { PaymentApplication } from "../models/PaymentApplication";
import { Receipt } from "../models/Receipt";
import { User } from "../models/User";
import { SettingsService } from "./settings.service";

const repo = () => AppDataSource.getRepository(Charge);

export function isOverdue(charge: Charge, asOfDate?: string): boolean {
  const ref = asOfDate
    ? new Date(asOfDate).setHours(0, 0, 0, 0)
    : new Date().setHours(0, 0, 0, 0);
  return new Date(charge.dueDate).getTime() < ref;
}

/** Lo mínimo para saber si una cuota quedó con el precio en Bs (ver `isBsLocked`). */
export interface BsLockable {
  bsLocked?: boolean;
  applications?: {
    payment?: { currency?: string | null; fromCredit?: boolean | null; status?: string | null } | null;
  }[] | null;
}

/**
 * Una cuota con precio en Bs (`bsPrice`) que ya recibió un abono confirmado de
 * un pago en Bs queda con ese precio: lo que falta se calcula contra `bsPrice`
 * sin importar con qué se pague el resto. Si no, un abono en Bs que pasa del
 * precio en divisas (p. ej. $217,59 de una cuota de $200 que en Bs cuesta
 * $220) la dejaba "cubierta" y nadie cobraba los $2,41 que faltan.
 *
 * Se lee de `bsLocked` (lo pone `markBsLocked`) o, si no, de las aplicaciones
 * cargadas con su pago. Sin ninguna de las dos, la cuota va al precio en divisas.
 */
export function isBsLocked(charge: BsLockable): boolean {
  if (charge.bsLocked !== undefined) return charge.bsLocked;
  return !!charge.applications?.some(
    (a) =>
      a.payment?.currency === PaymentCurrency.BS &&
      !a.payment?.fromCredit &&
      a.payment?.status === PaymentStatus.CONFIRMED
  );
}

/** Lo mismo que `isBsLocked`, en SQL, para la cuota con alias `alias`. */
export const bsLockedSql = (alias: string) =>
  `EXISTS (SELECT 1 FROM payment_applications bl_a JOIN payments bl_p ON bl_p.id = bl_a.payment_id
     WHERE bl_a.charge_id = ${alias}.id AND bl_p.currency = '${PaymentCurrency.BS}'
       AND bl_p.from_credit = false AND bl_p.status = '${PaymentStatus.CONFIRMED}')`;

/** Precio de la cuota para la deuda que se muestra (`baseAmount` sin moneda), en SQL. */
export const basePriceSql = (alias: string) =>
  `CASE WHEN COALESCE(${alias}.bs_price, 0) > 0 AND ${bsLockedSql(alias)}
        THEN ${alias}.bs_price ELSE ${alias}.amount END`;

/**
 * Marca `bsLocked` en cuotas cargadas sin sus aplicaciones, con una sola
 * consulta. Hace falta antes de calcular deuda o repartir un pago.
 */
export async function markBsLocked(
  charges: Charge[],
  manager: EntityManager = AppDataSource.manager
): Promise<void> {
  const withBs = charges.filter((c) => Number(c.bsPrice ?? 0) > 0);
  for (const c of charges) c.bsLocked = false;
  if (withBs.length === 0) return;
  const rows = await manager
    .createQueryBuilder(PaymentApplication, "a")
    .innerJoin("a.payment", "p")
    .innerJoin("a.charge", "c")
    .select("DISTINCT c.id", "chargeId")
    .where("c.id IN (:...ids)", { ids: withBs.map((c) => c.id) })
    .andWhere("p.currency = :bs", { bs: PaymentCurrency.BS })
    .andWhere("p.fromCredit = false")
    .andWhere("p.status = :ok", { ok: PaymentStatus.CONFIRMED })
    .getRawMany<{ chargeId: string }>();
  const locked = new Set(rows.map((r) => r.chargeId));
  for (const c of withBs) c.bsLocked = locked.has(c.id);
}

/**
 * Monto base de la cuota según la moneda del pago. En Bs puede costar otra cosa
 * (`bsPrice`, p. ej. una promoción por pagar en divisas); sin moneda —la deuda
 * que se muestra— se usa el monto en divisas. Una cuota ya abonada en Bs
 * cuesta `bsPrice` en cualquier moneda (`isBsLocked`).
 */
export function baseAmount(
  charge: { amount: number | string; bsPrice?: number | string | null } & BsLockable,
  currency?: PaymentCurrency
): number {
  const bs = Number(charge.bsPrice ?? 0);
  return bs > 0 && (currency === PaymentCurrency.BS || isBsLocked(charge)) ? bs : Number(charge.amount);
}

/**
 * Monto pendiente de pago de una cuota:
 * - PARTIAL: saldo restante (base − amountPaid), sin mora
 * - PENDING: base + mora si estaba vencida en la fecha de pago (asOfDate) y no es DIVISAS
 * La base depende de la moneda (ver `baseAmount`).
 */
export function amountDue(charge: Charge, currency?: PaymentCurrency, asOfDate?: string): number {
  if (charge.status === ChargeStatus.PAID || charge.status === ChargeStatus.EXONERATED) {
    return 0;
  }
  if (charge.status === ChargeStatus.PARTIAL) {
    const base  = baseAmount(charge, currency);
    const paid  = Number(charge.amountPaid ?? 0);
    const mora  = Number(charge.moraAmount ?? 0);
    // Si hay mora y la cuota está vencida, el pendiente incluye lo que falte de mora
    const moraApplies = mora > 0 && isOverdue(charge, asOfDate) && currency !== PaymentCurrency.DIVISAS;
    const total = base + (moraApplies ? mora : 0);
    return Math.max(0, Math.round((total - paid) * 100) / 100);
  }
  const base = baseAmount(charge, currency);
  const mora = Number(charge.moraAmount);
  const moraApplies =
    isOverdue(charge, asOfDate) && currency !== PaymentCurrency.DIVISAS && mora > 0;
  return Math.round((base + (moraApplies ? mora : 0)) * 100) / 100;
}

/**
 * Quita la condonación de una cuota y le devuelve el estado según lo abonado.
 * Lo usan el revertir explícito y el borrado de un pago de esa cuota (la
 * condonación se decidió sobre ese abono; sin él ya no aplica).
 */
export function clearWriteOff(charge: Charge): void {
  charge.writeOffAmount = 0;
  charge.writeOffReason = null;
  charge.writtenOffAt = null;
  charge.writtenOffBy = null;
  charge.status = Number(charge.amountPaid) > CREDIT_MIN ? ChargeStatus.PARTIAL : ChargeStatus.PENDING;
}

/**
 * Anula (elimina) cuotas no pagadas, dentro de una transacción. Lo abonado vuelve
 * al saldo a favor de su titular y se anota en cada pago como sobrante
 * (`creditAmount`): el pago sigue cuadrando, y si después se elimina, se
 * descuenta del saldo como cualquier sobrante. Un pago anulado que las nombraba
 * se conserva como registro, pero las suelta; uno en revisión o rechazado las
 * ata hasta que se resuelva. Devuelve lo acreditado en total.
 */
async function removeCharges(manager: EntityManager, charges: Charge[]): Promise<number> {
  if (charges.length === 0) return 0;
  const ids = charges.map((c) => c.id);
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const linked = await manager
    .createQueryBuilder(Payment, "p")
    .leftJoin("p.property", "prop")
    .select(["p.id", "p.status", "p.reference", "p.paymentDate", "p.rejectReason", "prop.id", "prop.code"])
    .where("p.status <> :confirmed", { confirmed: PaymentStatus.CONFIRMED })
    .andWhere(
      "(p.charge_id IN (:...ids) OR p.id IN (SELECT t.payment_id FROM payment_targets t WHERE t.charge_id IN (:...ids)))",
      { ids }
    )
    .orderBy("p.paymentDate", "DESC")
    .getMany();
  const annulled = (p: Payment) =>
    p.status === PaymentStatus.REJECTED && !!p.rejectReason?.startsWith(VOID_PREFIX);
  const blocking = linked.filter((p) => !annulled(p));
  if (blocking.length > 0) {
    const p = blocking.find((x) => x.status === PaymentStatus.PENDING) ?? blocking[0];
    const who = charges.length > 1 && p.property?.code ? `${p.property.code} tiene` : "Tiene";
    const which = `${p.reference ? `ref. ${p.reference}` : "sin referencia"}, del ${p.paymentDate}`;
    const what =
      p.status === PaymentStatus.PENDING
        ? `${who} un pago en revisión (${which}). Recházalo o elimínalo en Pagos y vuelve a intentarlo.`
        : `${who} un pago rechazado registrado (${which}). Elimínalo en Pagos › Rechazados y vuelve a intentarlo.`;
    throw new HttpError(409, `No se puede anular. ${what}`);
  }

  // Un recibo vigente no puede amparar una cuota sin pagar. Uno anulado se
  // conserva, pero deja de nombrar la cuota que desaparece.
  if ((await manager.count(Receipt, { where: { charge: { id: In(ids) }, voidedAt: IsNull() } })) > 0) {
    throw new HttpError(409, "No se puede anular: la cuota figura en un recibo vigente.");
  }
  await manager
    .createQueryBuilder()
    .update(Receipt)
    .set({ charge: null })
    .where("charge_id IN (:...ids)", { ids })
    .execute();

  // Lo abonado vuelve al saldo a favor de cada titular.
  const creditByOwner = new Map<string, number>();
  for (const c of charges) {
    const paid = round2(Number(c.amountPaid ?? 0));
    if (paid <= 0) continue;
    const ownerId = c.property?.owner?.id;
    if (!ownerId) {
      throw new HttpError(409, `${c.property?.code ?? "La cuota"} tiene abonos y no tiene titular a quien devolverlos`);
    }
    creditByOwner.set(ownerId, round2((creditByOwner.get(ownerId) ?? 0) + paid));
  }

  const applications = await manager.find(PaymentApplication, {
    where: { charge: { id: In(ids) } },
    relations: { payment: true },
  });
  const toCredit = new Map<string, { payment: Payment; amount: number }>();
  for (const app of applications) {
    // Los pagos anteriores al campo (null) ya deducen el sobrante del monto.
    if (app.payment.creditAmount == null) continue;
    const entry = toCredit.get(app.payment.id) ?? { payment: app.payment, amount: 0 };
    entry.amount = round2(entry.amount + Number(app.amount));
    toCredit.set(app.payment.id, entry);
  }
  for (const { payment, amount } of toCredit.values()) {
    await manager.update(Payment, payment.id, {
      creditAmount: round2(Number(payment.creditAmount) + amount),
    });
  }
  await manager.delete(PaymentApplication, { charge: { id: In(ids) } });

  for (const [ownerId, credited] of creditByOwner) {
    const owner = await manager.findOne(User, { where: { id: ownerId }, lock: { mode: "pessimistic_write" } });
    if (owner) {
      owner.creditBalance = round2(Number(owner.creditBalance ?? 0) + credited);
      await manager.save(User, owner);
    }
  }

  // Un pago cuya cuota principal desaparece pasa a apuntar a la siguiente que
  // eligió, o a ninguna si no le queda otra.
  await manager.query(
    `UPDATE payments p
        SET charge_id = (
          SELECT t.charge_id FROM payment_targets t
           WHERE t.payment_id = p.id AND NOT (t.charge_id = ANY($1::uuid[]))
           ORDER BY t.position LIMIT 1)
      WHERE p.charge_id = ANY($1::uuid[])`,
    [ids]
  );
  await manager.delete(PaymentTarget, { charge: { id: In(ids) } });
  await manager.delete(Charge, { id: In(ids) });
  return round2([...creditByOwner.values()].reduce((a, b) => a + b, 0));
}

export const ChargeService = {
  /** Cuotas de los departamentos donde el usuario es titular o autorizado. */
  async listForUser(userId: string): Promise<Charge[]> {
    return repo().find({
      where: [
        { property: { owner: { id: userId } } },
        { property: { authorized: { id: userId } } },
      ],
      order: { period: "DESC" },
      relations: {
        payments: { submittedBy: true },
        paymentTargets: { payment: { submittedBy: true } },
        coveringReceipt: { payment: { submittedBy: true } },
        applications: { payment: true },
      },
      // Pagos × cuotas elegidas × aplicaciones en un solo JOIN multiplican las
      // filas; por separado son consultas pequeñas.
      relationLoadStrategy: "query",
    });
  },

  /** Saldo pendiente en divisas: PENDING (con mora) + PARTIAL (saldo restante). */
  async balanceForUser(userId: string): Promise<number> {
    const { total } = await this.balanceBreakdownForUser(userId);
    return total;
  },

  /**
   * Saldo pendiente en divisas, total y separado por moneda de tasa: el
   * equivalente en Bs de cada parte se calcula con una tasa distinta.
   */
  async balanceBreakdownForUser(
    userId: string
  ): Promise<{ total: number; byCurrency: Record<RateCurrency, number> }> {
    const charges = await repo().find({
      where: [
        { property: { owner: { id: userId } }, status: ChargeStatus.PENDING },
        { property: { owner: { id: userId } }, status: ChargeStatus.PARTIAL },
        { property: { authorized: { id: userId } }, status: ChargeStatus.PENDING },
        { property: { authorized: { id: userId } }, status: ChargeStatus.PARTIAL },
      ],
    });
    await markBsLocked(charges);
    const byCurrency: Record<RateCurrency, number> = { [RateCurrency.USD]: 0, [RateCurrency.EUR]: 0 };
    let total = 0;
    for (const c of charges) {
      const due = amountDue(c);
      total += due;
      byCurrency[c.currency ?? RateCurrency.EUR] += due;
    }
    const round2 = (n: number) => Math.round(n * 100) / 100;
    return {
      total: round2(total),
      byCurrency: { [RateCurrency.USD]: round2(byCurrency.USD), [RateCurrency.EUR]: round2(byCurrency.EUR) },
    };
  },

  async listPeriods(): Promise<
    {
      period: string;
      type: ChargeType;
      count: number;
      total: number;
      hasSpecial: boolean;
      /** Monedas de tasa presentes en el lote (dos si se mezclaron). */
      currencies: RateCurrency[];
      /** Avance de la cobranza del lote (lo exonerado no cuenta: no se cobra). */
      progress: { billable: number; collected: number; paid: number; open: number; overdue: number; exonerated: number };
    }[]
  > {
    // La cobranza de cada lote se agrega aquí mismo. Antes la pantalla de Cobros
    // pedía todas las cuotas de cada período (con sus pagos) solo para sumarlas, y
    // con muchos departamentos y meses tardaba varios segundos en cargar.
    const open = `charge.status IN ('${ChargeStatus.PENDING}', '${ChargeStatus.PARTIAL}')`;
    const rows = await repo()
      .createQueryBuilder("charge")
      .select("charge.period", "period")
      .addSelect("charge.type", "type")
      .addSelect("COUNT(*)", "count")
      .addSelect("COALESCE(SUM(charge.amount), 0)", "total")
      .addSelect("STRING_AGG(DISTINCT charge.currency, ',')", "currencies")
      .addSelect(`COALESCE(SUM(CASE WHEN charge.status <> '${ChargeStatus.EXONERATED}' THEN charge.amount ELSE 0 END), 0)`, "billable")
      .addSelect(
        `COALESCE(SUM(CASE WHEN charge.status = '${ChargeStatus.PAID}' THEN charge.amount
          WHEN charge.status = '${ChargeStatus.PARTIAL}' THEN LEAST(charge.amount, COALESCE(charge.amount_paid, 0))
          ELSE 0 END), 0)`,
        "collected"
      )
      .addSelect(`COUNT(*) FILTER (WHERE charge.status = '${ChargeStatus.PAID}')`, "paid")
      .addSelect(`COUNT(*) FILTER (WHERE ${open})`, "open")
      .addSelect(`COUNT(*) FILTER (WHERE ${open} AND charge.due_date < CURRENT_DATE)`, "overdue")
      .addSelect(`COUNT(*) FILTER (WHERE charge.status = '${ChargeStatus.EXONERATED}')`, "exonerated")
      .groupBy("charge.period, charge.type")
      .orderBy("charge.period", "DESC")
      .addOrderBy("charge.type", "ASC")
      .getRawMany<{
        period: string; type: string; count: string; total: string; currencies: string | null;
        billable: string; collected: string; paid: string; open: string; overdue: string; exonerated: string;
      }>();

    return rows.map((r) => ({
      period: r.period,
      type: r.type as ChargeType,
      count: Number(r.count),
      total: Number(r.total),
      hasSpecial: r.type === ChargeType.SPECIAL,
      currencies: (r.currencies ?? RateCurrency.EUR).split(",").filter(isRateCurrency),
      progress: {
        billable: Number(r.billable),
        collected: Number(r.collected),
        paid: Number(r.paid),
        open: Number(r.open),
        overdue: Number(r.overdue),
        exonerated: Number(r.exonerated),
      },
    }));
  },

  /**
   * Cambia la moneda de tasa de las cuotas no pagadas de un lote (o de una sola
   * cuota con `chargeId`). Las pagadas no se tocan: sus pagos ya congelaron la
   * tasa. Lo abonado se conserva porque el monto de la cuota es en divisas.
   */
  async setCurrency(
    currency: RateCurrency,
    scope: { chargeId: string } | { period: string; type?: string }
  ): Promise<{ updated: number }> {
    const qb = repo()
      .createQueryBuilder()
      .update(Charge)
      .set({ currency })
      .where("status IN (:...statuses)", {
        statuses: [ChargeStatus.PENDING, ChargeStatus.PARTIAL, ChargeStatus.EXONERATED],
      });
    if ("chargeId" in scope) {
      qb.andWhere("id = :id", { id: scope.chargeId });
    } else {
      qb.andWhere("period = :period", { period: scope.period });
      if (scope.type) qb.andWhere("type = :type", { type: scope.type });
    }
    const result = await qb.execute();
    return { updated: result.affected ?? 0 };
  },

  /**
   * Corrige el vencimiento de las cuotas no pagadas de un lote (o de una sola con
   * `chargeId`). La mora se decide al confirmar cada pago comparando su fecha con
   * este vencimiento, así que un vencimiento mal cargado hacía que el pago con
   * mora no cuadrara. Las pagadas no se tocan: su mora ya quedó decidida.
   */
  async setDueDate(
    dueDate: string,
    scope: { chargeId: string } | { period: string; type?: string }
  ): Promise<{ updated: number }> {
    const qb = repo()
      .createQueryBuilder()
      .update(Charge)
      .set({ dueDate })
      .where("status IN (:...statuses)", {
        statuses: [ChargeStatus.PENDING, ChargeStatus.PARTIAL, ChargeStatus.EXONERATED],
      });
    if ("chargeId" in scope) {
      qb.andWhere("id = :id", { id: scope.chargeId });
    } else {
      qb.andWhere("period = :period", { period: scope.period });
      if (scope.type) qb.andWhere("type = :type", { type: scope.type });
    }
    const result = await qb.execute();
    return { updated: result.affected ?? 0 };
  },

  /**
   * Fija la mora por vencimiento de las cuotas regulares no pagadas de un lote
   * (p. ej. se emitió con mora 0). Igual que el vencimiento, se aplica a los pagos
   * que se confirmen después; las pagadas no se tocan.
   */
  async setMora(moraAmount: number, scope: { period: string }): Promise<{ updated: number }> {
    const result = await repo()
      .createQueryBuilder()
      .update(Charge)
      .set({ moraAmount })
      .where("status IN (:...statuses)", {
        statuses: [ChargeStatus.PENDING, ChargeStatus.PARTIAL, ChargeStatus.EXONERATED],
      })
      .andWhere("period = :period", { period: scope.period })
      .andWhere("type = :type", { type: ChargeType.REGULAR })
      .execute();
    return { updated: result.affected ?? 0 };
  },

  /**
   * Corrige el monto (y el precio en Bs) de cuotas no pagadas: una o un lote, p.
   * ej. si se emitieron con un monto equivocado. Las pagadas no se tocan; una con
   * abono no puede quedar por debajo de lo abonado, y una con un pago en revisión
   * espera a que se resuelva (ese pago se calculó con el monto anterior).
   */
  async setAmount(
    amount: number,
    bsPrice: number | null,
    scope: { chargeId: string } | { period: string; type?: string }
  ): Promise<{ updated: number }> {
    return AppDataSource.transaction(async (manager) => {
      const qb = manager
        .createQueryBuilder(Charge, "c")
        .leftJoinAndSelect("c.property", "prop")
        .where("c.status IN (:...statuses)", {
          statuses: [ChargeStatus.PENDING, ChargeStatus.PARTIAL, ChargeStatus.EXONERATED],
        });
      if ("chargeId" in scope) {
        qb.andWhere("c.id = :id", { id: scope.chargeId });
      } else {
        qb.andWhere("c.period = :period", { period: scope.period });
        if (scope.type) qb.andWhere("c.type = :type", { type: scope.type });
      }
      const charges = await qb.getMany();
      if (charges.length === 0) {
        throw new HttpError(
          409,
          "chargeId" in scope
            ? "La cuota ya está pagada: su monto quedó fijado por el pago"
            : "El lote no tiene cuotas sin pagar"
        );
      }

      // Con abono, el monto nuevo debe dejar algo por pagar en cualquier moneda.
      const lowest = Math.min(amount, bsPrice ?? amount);
      const short = charges.filter((c) => Number(c.amountPaid ?? 0) >= lowest - 0.005);
      if (short.length > 0) {
        const which = short.map((c) => c.property?.code ?? c.period).slice(0, 5).join(", ");
        throw new HttpError(
          409,
          `${short.length === 1 ? "Una cuota ya tiene" : `${short.length} cuotas ya tienen`} abonado lo mismo o más ` +
            `que el monto nuevo (${which}). Corrígela con un monto mayor a lo abonado, o anúlala.`
        );
      }

      const ids = charges.map((c) => c.id);
      const inReview = await manager
        .createQueryBuilder(Payment, "p")
        .where("p.status = :pending", { pending: PaymentStatus.PENDING })
        .andWhere(
          "(p.charge_id IN (:...ids) OR p.id IN (SELECT t.payment_id FROM payment_targets t WHERE t.charge_id IN (:...ids)))",
          { ids }
        )
        .getCount();
      if (inReview > 0) {
        throw new HttpError(
          409,
          `${inReview === 1 ? "Hay un pago en revisión" : `Hay ${inReview} pagos en revisión`} de estas cuotas, ` +
            "calculado con el monto anterior: confírmalo o recházalo antes de corregir el monto."
        );
      }

      await manager
        .createQueryBuilder()
        .update(Charge)
        .set({ amount, bsPrice })
        .where("id IN (:...ids)", { ids })
        .execute();
      return { updated: ids.length };
    });
  },

  listForPeriod(period: string, type?: string): Promise<Charge[]> {
    const where: any = { period };
    if (type) where.type = type;
    return repo().find({
      where,
      order: { property: { code: "ASC" } },
      relations: {
        payments: { submittedBy: true },
        paymentTargets: { payment: { submittedBy: true } },
        // Para saber si la cuota quedó con el precio en Bs (`isBsLocked`).
        applications: { payment: true },
      },
      relationLoadStrategy: "query",
    });
  },

  listForProperty(propertyId: string): Promise<Charge[]> {
    return repo().find({
      where: { property: { id: propertyId } },
      order: { period: "DESC" },
      // Sin estas relaciones el serializador no puede armar confirmedPayment y
      // el panel se queda sin el número de recibo para descargar el PDF.
      relations: {
        payments: { submittedBy: true },
        paymentTargets: { payment: { submittedBy: true } },
        coveringReceipt: { payment: { submittedBy: true } },
        applications: { payment: true },
      },
      // Pagos × cuotas elegidas × aplicaciones en un solo JOIN multiplican las
      // filas; por separado son consultas pequeñas.
      relationLoadStrategy: "query",
    });
  },

  async getById(id: string): Promise<Charge> {
    const charge = await repo().findOne({
      where: { id },
      relations: { property: { owner: true } },
    });
    if (!charge) throw new HttpError(404, "Cuota no encontrada");
    await markBsLocked([charge]);
    return charge;
  },

  async generateForPeriod(input: {
    period: string;
    amount: number;
    /** Monto si se paga en Bs; null = el mismo `amount`. */
    bsPrice?: number | null;
    moraAmount: number;
    dueDate: string;
    type: ChargeType;
    currency: RateCurrency;
    towerIds?: string[];
    propertyIds?: string[];
    description?: string;
  }): Promise<{ created: number }> {
    const { period, amount, bsPrice, moraAmount, dueDate, type, currency, towerIds, propertyIds, description } = input;
    const filterByTowers = towerIds && towerIds.length > 0;
    const filterByProperties = propertyIds && propertyIds.length > 0;

    const propRepo = AppDataSource.getRepository(Property);
    let propQuery = propRepo
      .createQueryBuilder("property")
      .leftJoinAndSelect("property.tower", "tower")
      .leftJoinAndSelect("property.owner", "owner");

    if (filterByProperties) {
      propQuery = propQuery.where("property.id IN (:...propertyIds)", { propertyIds });
    } else if (filterByTowers) {
      propQuery = propQuery.where("tower.id IN (:...towerIds)", { towerIds });
    }

    const properties = await propQuery.getMany();
    if (properties.length === 0) {
      throw new HttpError(400, "No hay departamentos seleccionados");
    }

    if (type === ChargeType.REGULAR) {
      const propertyIds = properties.map((p) => p.id);
      const existing = await repo()
        .createQueryBuilder("charge")
        .where("charge.period = :period", { period })
        .andWhere("charge.type = :type", { type: ChargeType.REGULAR })
        .andWhere("charge.property_id IN (:...propertyIds)", { propertyIds })
        .getCount();

      if (existing > 0) {
        let scope = "";
        if (filterByProperties) scope = " en los departamentos seleccionados";
        else if (filterByTowers) scope = " en las torres seleccionadas";
        throw new HttpError(
          409,
          `Ya existe una cuota regular para ${period}${scope}`
        );
      }
    }

    const desc =
      description?.trim() ||
      (type === ChargeType.REGULAR
        ? `Cuota de asociación ${period}`
        : `Cuota especial ${period}`);

    const effectiveMora = type === ChargeType.SPECIAL ? 0 : moraAmount;

    const charges = properties.map((property) =>
      repo().create({
        property: { id: property.id } as Property,
        period,
        description: desc,
        type,
        amount,
        bsPrice: bsPrice ?? null,
        currency,
        moraAmount: effectiveMora,
        dueDate,
        status: ChargeStatus.PENDING,
        amountPaid: 0,
      })
    );

    // El saldo a favor NO se aplica solo a las cuotas nuevas: las saldaba sin
    // pago ni recibo, y si el pago que lo originó resultaba duplicado o se
    // borraba, la cuota quedaba pagada con dinero que no existía.
    await repo().save(charges);

    return { created: charges.length };
  },

  /**
   * Cierra una cuota con abono parcial perdonando el saldo restante (p. ej. el
   * vecino pagó 20 de 25 por un error de tasa). Queda PAID con lo condonado y el
   * motivo registrados, y se emite el recibo ligado al último pago de la cuota.
   */
  async writeOff(id: string, reason: string, adminId: string): Promise<Charge> {
    const motivo = (reason ?? "").trim();
    if (motivo.length < 5) {
      throw new HttpError(400, "Indica el motivo de la condonación (mínimo 5 caracteres)");
    }

    const chargeId = await AppDataSource.transaction(async (manager) => {
      const charge = await manager.findOne(Charge, {
        where: { id },
        relations: { payments: true },
      });
      if (!charge) throw new HttpError(404, "Cuota no encontrada");
      if (charge.status !== ChargeStatus.PARTIAL) {
        throw new HttpError(409, "Solo se condona el saldo de una cuota con abono parcial");
      }
      if (charge.payments?.some((p) => p.status === PaymentStatus.PENDING)) {
        throw new HttpError(
          409,
          "La cuota tiene un pago pendiente de revisión: confírmalo o recházalo antes de condonar"
        );
      }

      // Lo que el panel muestra como pendiente (con mora si ya venció).
      await markBsLocked([charge], manager);
      const remaining = amountDue(charge);
      if (remaining <= 0) throw new HttpError(409, "La cuota no tiene saldo pendiente");

      // El recibo va con el último pago que abonó a la cuota. Sin registro de
      // aplicaciones (pagos antiguos) se usa el último pago confirmado.
      const lastApp = await manager.findOne(PaymentApplication, {
        where: { charge: { id: charge.id } },
        order: { createdAt: "DESC" },
        relations: { payment: true },
      });
      const payment =
        lastApp?.payment ??
        [...(charge.payments ?? [])]
          .filter((p) => p.status === PaymentStatus.CONFIRMED)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];

      charge.writeOffAmount = remaining;
      charge.writeOffReason = motivo;
      charge.writtenOffAt = new Date();
      charge.writtenOffBy = { id: adminId } as User;
      charge.status = ChargeStatus.PAID;
      await manager.save(Charge, charge);

      // Sin un pago detrás (abonos del saldo a favor automático de antes) no
      // hay dinero que acreditar con un recibo: la cuota se cierra igual y la
      // condonación queda a la vista en el estado de cuenta del vecino.
      if (payment) {
        const prefix = await SettingsService.get("receipt_prefix");
        const num = await SettingsService.nextReceiptNumber();
        const receipt = await manager.save(
          manager.create(Receipt, {
            payment,
            charge,
            receiptNumber: `${prefix}-${String(num).padStart(8, "0")}`,
            issuedBy: { id: adminId } as User,
          })
        );
        charge.coveringReceipt = receipt;
        await manager.save(Charge, charge);
      }
      return charge.id;
    });

    return this.getWithPayments(chargeId);
  },

  /** Deshace una condonación: la cuota vuelve a parcial y se anula su recibo. */
  async revertWriteOff(id: string): Promise<Charge> {
    await AppDataSource.transaction(async (manager) => {
      const charge = await manager.findOne(Charge, {
        where: { id },
        relations: { coveringReceipt: true },
      });
      if (!charge) throw new HttpError(404, "Cuota no encontrada");
      if (!(Number(charge.writeOffAmount) > 0)) {
        throw new HttpError(409, "La cuota no tiene saldo condonado");
      }

      // Una cuota parcial no tiene recibo (solo se emite al quedar pagada), así
      // que el que la cubre ahora es el que emitió la condonación.
      const receipt = charge.coveringReceipt;
      clearWriteOff(charge);
      charge.coveringReceipt = null;
      await manager.save(Charge, charge);
      if (receipt) await manager.remove(Receipt, receipt);
    });
    return this.getWithPayments(id);
  },

  /** Cuota con lo que necesita el serializador (pagos y recibo). */
  async getWithPayments(id: string): Promise<Charge> {
    const charge = await repo().findOne({
      where: { id },
      relations: {
        payments: { submittedBy: true },
        paymentTargets: { payment: { submittedBy: true } },
        coveringReceipt: { payment: { submittedBy: true } },
        applications: { payment: true },
      },
      // Pagos × cuotas elegidas × aplicaciones en un solo JOIN multiplican las
      // filas; por separado son consultas pequeñas.
      relationLoadStrategy: "query",
    });
    if (!charge) throw new HttpError(404, "Cuota no encontrada");
    return charge;
  },

  /**
   * Anula una cuota que no debió emitirse o se emitió mal (ver `removeCharges`).
   * Una cuota pagada no se anula: primero se elimina o anula su pago.
   * Devuelve lo que pasó al saldo a favor.
   */
  async deleteCharge(id: string): Promise<number> {
    return AppDataSource.transaction(async (manager) => {
      const charge = await manager.findOne(Charge, {
        where: { id },
        relations: { property: { owner: true } },
      });
      if (!charge) throw new HttpError(404, "Cuota no encontrada");
      if (charge.status === ChargeStatus.PAID) {
        throw new HttpError(
          409,
          "La cuota está pagada: elimina o anula primero el pago que la pagó en Pagos."
        );
      }
      return removeCharges(manager, [charge]);
    });
  },

  /** Anula todas las cuotas de un lote; si alguna ya está pagada, no anula ninguna. */
  async deletePeriod(period: string, type?: string): Promise<{ deleted: number; credited: number }> {
    return AppDataSource.transaction(async (manager) => {
      const charges = await manager.find(Charge, {
        where: { period, ...(type ? { type: type as ChargeType } : {}) },
        relations: { property: { owner: true } },
      });
      const paid = charges.filter((c) => c.status === ChargeStatus.PAID).length;
      if (paid > 0) {
        throw new HttpError(
          409,
          `No se puede anular el lote: ${paid} ${paid === 1 ? "cuota ya está pagada" : "cuotas ya están pagadas"}. ` +
            "Corrige el monto del lote o anula una por una las que no correspondan."
        );
      }
      const credited = await removeCharges(manager, charges);
      return { deleted: charges.length, credited };
    });
  },

  async setExonerated(id: string, exonerated: boolean): Promise<Charge> {
    const charge = await this.getById(id);
    if (charge.status === ChargeStatus.PAID) {
      throw new HttpError(409, "La cuota ya fue pagada");
    }
    // Exonerar una parcial haría desaparecer lo que el vecino ya abonó; para
    // perdonar solo el resto está la condonación.
    if (charge.status === ChargeStatus.PARTIAL) {
      throw new HttpError(409, "La cuota tiene un abono: usa «Condonar saldo» para perdonar el resto");
    }
    charge.status = exonerated ? ChargeStatus.EXONERATED : ChargeStatus.PENDING;
    return repo().save(charge);
  },
};
