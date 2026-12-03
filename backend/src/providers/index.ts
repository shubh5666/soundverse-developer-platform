import type { MusicProvider } from "./types";
import { config } from "../config";
import { ElevenLabsMusicProvider } from "./elevenlabs-provider";
import { MockMusicProvider } from "./mock-provider";

const mock = new MockMusicProvider();
const live = new ElevenLabsMusicProvider();

export function providerForJob(isTestJob: boolean, _providerAttempt: number): MusicProvider {
  if (isTestJob || (config.env === "test" && config.mockAllProviders)) return mock;
  // A retry remains on the same provider. Moving a request to another music
  // model can change the commercial rights behind a requested license; there
  // is no demonstrated provider-entitlement equivalence to safely automate.
  return live;
}
