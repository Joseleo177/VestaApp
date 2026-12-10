export enum UserRole {
  ADMIN = "ADMIN",
  OWNER = "OWNER",
  /** Autorizado de uno o más departamentos (un OWNER también puede serlo). */
  AUTHORIZED = "AUTHORIZED",
}

/** Roles que acceden al panel de residente (titular o autorizado). */
export const RESIDENT_ROLES = [UserRole.OWNER, UserRole.AUTHORIZED] as const;

export enum PaymentStatus {
  PENDING = "PENDING",
  CONFIRMED = "CONFIRMED",
  REJECTED = "REJECTED",
}

export enum ChargeStatus {
  PENDING = "PENDING",
  PAID = "PAID",
  EXONERATED = "EXONERATED",
  PARTIAL = "PARTIAL",
}

export enum ChargeType {
  REGULAR = "REGULAR",
  SPECIAL = "SPECIAL",
}

export enum PaymentCurrency {
  DIVISAS = "DIVISAS",
  BS = "BS",
}

/**
 * Tasa BCV con la que una cuota se convierte a Bs. El monto de la cuota siempre
 * es en divisas ($); la moneda solo decide qué tasa aplica al pagar en Bs.
 */
export enum RateCurrency {
  USD = "USD",
  EUR = "EUR",
}

/** Letra del documento: V/E cédula, J/G RIF. */
export type DocumentType = "V" | "E" | "J" | "G";
export const DOCUMENT_TYPES: DocumentType[] = ["V", "E", "J", "G"];

export interface User {
  id: string;
  cedula: string;
  cedulaTipo?: DocumentType;
  fullName: string;
  phone?: string;
  email?: string;
  role: UserRole;
  isActive?: boolean;
  createdAt?: string;
}

export interface Tower {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
}

export interface Property {
  id: string;
  code: string;
  tower?: Tower | null;
  aliquotPercentage: number;
  owner?: User;
  /** Persona autorizada a operar la unidad; puede ser el mismo titular. */
  authorized?: User | null;
  createdAt?: string;
}

export interface ChargeConfirmedPayment {
  id: string;
  reference: string;
  bank: string;
  paymentDate: string;
  amount: number;
  amountBs: number | null;
  exchangeRate?: number | null;
  rateCurrency?: RateCurrency | null;
  currency: PaymentCurrency;
  ownerName: string | null;
  receiptNumber: string | null;
}

/** Pago registrado por el vecino que el administrador aún no ha revisado. */
export interface ChargePendingPayment {
  id: string;
  amount: number;
  amountBs: number | null;
  exchangeRate?: number | null;
  rateCurrency?: RateCurrency | null;
  currency: PaymentCurrency;
  reference: string;
  bank: string;
  paymentDate: string;
}

/** Lo que un pago confirmado aportó a una cuota. */
export interface ChargeApplication {
  paymentId: string | null;
  reference: string | null;
  bank: string | null;
  paymentDate: string | null;
  amount: number;
  /** Pago hecho con saldo a favor: se puede deshacer. */
  fromCredit?: boolean;
}

export interface Charge {
  id: string;
  period: string;
  description: string;
  type: ChargeType;
  amount: number;
  /** Lo que cuesta si se paga en Bs (p. ej. una promoción); null = lo mismo que `amount`. */
  bsPrice?: number | null;
  /** Tasa con que se convierte a Bs. */
  currency: RateCurrency;
  amountPaid?: number;
  moraAmount?: number;
  dueDate: string;
  status: ChargeStatus;
  overdue?: boolean;
  amountDue?: number;
  amountDueDivisas?: number;
  /** Lo que falta si se paga en Bs (solo cuotas con `bsPrice`). */
  amountDueBs?: number | null;
  /** Ya abonada en Bs: cuesta `bsPrice` pague como pague el resto. */
  bsLocked?: boolean;
  /** Lo que cubre el saldo a favor (al precio en Bs si ya se abonó en Bs). */
  amountDueCredit?: number;
  /** Saldo que el admin condonó al cerrar la cuota parcial. */
  writeOff?: { amount: number; reason: string; at: string | null } | null;
  confirmedPayment?: ChargeConfirmedPayment | null;
  pendingPayment?: ChargePendingPayment | null;
  /** Todos los pagos que abonaron a la cuota, en orden (vacío en pagos antiguos). */
  applications?: ChargeApplication[] | null;
  property?: { id: string; code: string; tower?: { id: string; name: string } | null };
  createdAt?: string;
}

export type Invoice = Charge;

export interface Receipt {
  id: string;
  receiptNumber: string;
  pdfFilePath: string;
  issuedAt: string;
  /** Cuota que ampara este recibo (directa o cerrada en cascada). */
  charge?: Charge | null;
  /** Anulado al eliminar un pago que tocó sus cuotas: se conserva, no se borra. */
  voidedAt?: string | null;
  voidReason?: string | null;
}

export interface Payment {
  id: string;
  property: Property;
  submittedBy: User;
  charge?: Charge | null;
  amount: number;
  currency: PaymentCurrency;
  exchangeRate?: number | null;
  /** Moneda de `exchangeRate` (solo pagos en Bs). */
  rateCurrency?: RateCurrency | null;
  amountBs?: number | null;
  bank: string;
  reference: string;
  paymentDate: string;
  proofFilePath: string;
  status: PaymentStatus;
  reviewedAt?: string | null;
  rejectReason?: string | null;
  receipts?: Receipt[] | null;
  /** Cuotas elegidas para un pago de varias cuotas, en orden. */
  targets?: { position: number; charge: Charge }[] | null;
  /** Lo que el pago aplicó a cada cuota al confirmarse. */
  applications?: { amount: number | string; charge: Charge }[] | null;
  /** Sobrante que no cupo en ninguna cuota y fue al saldo a favor. */
  creditAmount?: number | string | null;
  /** Pagado con el saldo a favor: no es dinero nuevo. */
  fromCredit?: boolean;
  createdAt: string;
}

export interface AccountStatement {
  balance: number;
  /** Deuda separada por tasa, para calcular el equivalente en Bs. */
  balanceByCurrency?: Record<RateCurrency, number>;
  creditBalance: number;
  charges: Charge[];
}

export interface AuthSession {
  token: string;
  user: User;
}
