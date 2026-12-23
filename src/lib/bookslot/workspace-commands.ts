import type {
  AppointmentCommand,
  AppointmentCommandInput,
  AppointmentCommandResult,
} from "./commands";
import type { Preferences, Service, Staff } from "./types";
import type {
  PublicationCommand,
  PublicationCommandInput,
  PublicationResult,
} from "./publication-commands";
import type {
  CustomerCommand,
  CustomerCommandInput,
  CustomerCommandResult,
} from "./customer-commands";

export type ResourceCommand = { operationId: string } & (
  | {
      kind: "service.save";
      serviceId?: string;
      expectedVersion?: number;
      draft: Omit<Service, "id" | "version" | "staff"> & { staffIds?: string[] };
    }
  | { kind: "service.archive" | "service.duplicate"; serviceId: string; expectedVersion: number }
  | { kind: "service.enabled"; serviceId: string; expectedVersion: number; enabled: boolean }
  | {
      kind: "staff.save";
      staffId?: string;
      expectedVersion?: number;
      draft: Omit<Staff, "id" | "version">;
    }
  | { kind: "staff.archive"; staffId: string; expectedVersion: number }
  | { kind: "preferences.save"; expectedVersion: number; preferences: Preferences }
  | { kind: "business.save"; expectedVersion: number; name: string; industry: string }
);
type WithoutOperation<T> = T extends unknown ? Omit<T, "operationId"> : never;
export type ResourceCommandInput = WithoutOperation<ResourceCommand>;
export type ResourceCommandResult = {
  id: string;
  kind: ResourceCommand["kind"];
  version: number;
  operationId: string;
  replayed: boolean;
  warnings: string[];
};
export type WorkspaceCommand =
  AppointmentCommand | ResourceCommand | CustomerCommand | PublicationCommand;
export type WorkspaceCommandInput =
  AppointmentCommandInput | ResourceCommandInput | CustomerCommandInput | PublicationCommandInput;
export type WorkspaceCommandResult =
  AppointmentCommandResult | ResourceCommandResult | CustomerCommandResult | PublicationResult;
