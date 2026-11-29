import type { DataTransport, PullPayload, SnapshotPayload, TransportResult } from "@/services/cloud/data-session";
import * as actions from "./data-actions";

/** The app's data transport: Server Actions (session cookies stay HttpOnly on the server). */
export const serverActionTransport: DataTransport = {
  load: () => actions.loadCloudData() as Promise<TransportResult<{ snapshot: SnapshotPayload }>>,
  apply: (changes) => actions.applyCloudChanges(changes),
  savePreferences: (input) => actions.saveCloudPreferences(input),
  fetchRecords: (entity, ids) => actions.fetchCloudRecords(entity, ids),
  push: (deviceId, operations) => actions.pushCloudOperations(deviceId, operations),
  pull: (since) => actions.pullCloudChanges(since) as Promise<TransportResult<PullPayload>>,
  getKeyMaterial: () => actions.getCloudKeyMaterial(),
  keysSetup: (input) => actions.setupCloudKeys(input),
  keysReplaceEnvelope: (envelope) => actions.replaceCloudKeyEnvelope(envelope),
  keysAddDataKey: (expected, dataKey) => actions.addCloudDataKey(expected, dataKey),
  keysRotateRoot: (expected, envelopes, dataKeys) => actions.rotateCloudRootKey(expected, envelopes, dataKeys),
  keysPurge: (root) => actions.purgeCloudKeys(root),
  scrubSignupName: () => actions.scrubCloudSignupName(),
};
