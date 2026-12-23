import type { Status } from "./types";

export type AppointmentCreate = {
  customerId?: string;
  kind: "appointment.create";
  operationId: string;
  serviceId: string;
  staffId: string;
  date: string;
  time: string;
  name: string;
  email: string;
  phone?: string;
  notes?: string;
};
type Existing = { appointmentId: string; expectedVersion: number; operationId: string };
export type AppointmentCommand =
  | AppointmentCreate
  | (Existing &
      (
        | {
            kind: "appointment.status";
            status: Exclude<
              Status,
              "Pending verification" | "Awaiting reconfirmation" | "Confirmed"
            >;
            reason?: string;
          }
        | { kind: "appointment.notes"; notes: string }
        | { kind: "appointment.reschedule"; date: string; time: string }
        | { kind: "appointment.attendance"; status: "Completed" | "No-show" }
        | { kind: "appointment.reconfirm" }
        | { kind: "appointment.verify" }
      ));
export type AppointmentCommandResult = {
  id: string;
  version: number;
  status: Status;
  date: string;
  time: string;
  operationId: string;
  replayed: boolean;
};
type WithoutOperation<T> = T extends unknown ? Omit<T, "operationId"> : never;
export type AppointmentCommandInput = WithoutOperation<AppointmentCommand>;
type ChangeFields<T> = T extends unknown
  ? Omit<T, "operationId" | "appointmentId" | "expectedVersion">
  : never;
export type AppointmentChange = ChangeFields<Exclude<AppointmentCommand, AppointmentCreate>>;
