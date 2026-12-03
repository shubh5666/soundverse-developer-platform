import { audioObjectKey } from "./audio-storage";

describe("lease-specific audio object keys", () => {
  it("keeps a recovered worker's output separate from a stale worker's output", () => {
    const generationId = "gen_lease_recovery";
    const staleWorkerKey = audioObjectKey(generationId, "11111111-1111-1111-1111-111111111111");
    const recoveredWorkerKey = audioObjectKey(generationId, "22222222-2222-2222-2222-222222222222");

    expect(staleWorkerKey).not.toBe(recoveredWorkerKey);
    expect(staleWorkerKey).toMatch(/^generations\/gen_lease_recovery\//);
    expect(recoveredWorkerKey).toMatch(/\.mp3$/);
  });
});
