/** The same local identity is used for preferences, native leases and session cancellation.
 * Local, BYOK and account connections never inherit another profile's dialogue. */
export type EmployeeLocalOwner = { profile: string } | { serverUrl: string; enterpriseId: string; employeeId: string };
export function employeeLocalOwnerKey(owner: EmployeeLocalOwner): string {
  if ("profile" in owner && owner.profile) return owner.profile;
  if ("employeeId" in owner && owner.employeeId && owner.enterpriseId && owner.serverUrl) {
    return JSON.stringify([owner.serverUrl, owner.enterpriseId, owner.employeeId]);
  }
  throw Error("SideDive user unavailable");
}
