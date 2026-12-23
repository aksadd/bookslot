export class CommandFailure extends Error {
  readonly code: "VERSION_CONFLICT" | "OPERATION_CONFLICT" | "RULE_REJECTED";
  readonly currentVersion: number | undefined;
  constructor(code: CommandFailure["code"], message: string, currentVersion?: number) {
    super(message);
    this.code = code;
    this.currentVersion = currentVersion;
  }
}
