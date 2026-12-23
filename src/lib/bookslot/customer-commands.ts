export type CustomerDraft = { name: string; email: string; phone: string; notes: string };
export type CustomerCommand = { operationId: string } & (
  | { kind: "customer.create"; draft: CustomerDraft }
  | { kind: "customer.update"; customerId: string; expectedVersion: number; draft: CustomerDraft }
  | { kind: "customer.archive"; customerId: string; expectedVersion: number }
);
type WithoutOperation<T> = T extends unknown ? Omit<T, "operationId"> : never;
export type CustomerCommandInput = WithoutOperation<CustomerCommand>;
export type CustomerCommandResult = {
  id: string;
  version: number;
  kind: CustomerCommand["kind"];
  operationId: string;
  replayed: boolean;
  warnings: string[];
};
export type CustomerRecord = {
  id: string;
  version: number;
  name: string;
  email: string;
  phone: string;
  notes?: string;
  archivedAt?: string | null;
  completed: number;
  noShows: number;
  cancelled: number;
  upcoming: number;
  nextDate: string | null;
  nextTime: string | null;
};
