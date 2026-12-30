/** A deploy the real client refuses before writing anything; app.onError answers it as JSON with its status. */
export class StudioDeployRefusal extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: Record<string, unknown>;
  constructor(code: string, message: string, status = 422, detail?: Record<string, unknown>) {
    super(message);
    this.name = "StudioDeployRefusal";
    this.code = code;
    this.status = status;
    if (detail) this.detail = detail;
  }
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message, ...this.detail } }, { status: this.status });
  }
}
