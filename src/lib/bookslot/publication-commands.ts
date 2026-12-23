export type PublicationCommand = {
  kind: "business.publication";
  operationId: string;
  expectedVersion: number;
  /** Canonical workspace revision reviewed by the operator. */
  expectedEventCursor: string;
  published: boolean;
};
export type PublicationCommandInput = Omit<PublicationCommand, "operationId">;
export type PublicationResult = {
  id: string;
  kind: "business.publication";
  operationId: string;
  version: number;
  published: boolean;
  replayed: boolean;
};
