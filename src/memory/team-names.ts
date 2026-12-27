// One person reads this store, so no team has a name here.
export async function readTeamNames(_database: unknown, _segmentIds: readonly string[], _requester: unknown): Promise<ReadonlyMap<string, string>> {
  return new Map();
}
