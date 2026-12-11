/** A single message surfaced to the user. Not thrown — collected and returned. */
export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  severity: Severity;
  message: string;
  /** 1-based source line, when the stage can attribute one. */
  line?: number;
}

export const error = (message: string, line?: number): Diagnostic => ({
  severity: "error",
  message,
  line,
});

export const warning = (message: string, line?: number): Diagnostic => ({
  severity: "warning",
  message,
  line,
});

export const info = (message: string, line?: number): Diagnostic => ({
  severity: "info",
  message,
  line,
});
