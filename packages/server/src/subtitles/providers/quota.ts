// A service has no quota left. The search job does not call the provider again before `until`.
export class QuotaError extends Error {
  until: number;
  constructor(until: number) {
    super('The provider has no quota left.');
    this.until = until;
  }
}
