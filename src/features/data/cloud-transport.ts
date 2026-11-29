import type { DataTransport, SnapshotPayload, TransportResult } from "@/services/cloud/data-session";
import * as actions from "./data-actions";

/** The app's data transport: Server Actions (session cookies stay HttpOnly on the server). */
export const serverActionTransport: DataTransport = {
  load: () => actions.loadCloudData() as Promise<TransportResult<{ snapshot: SnapshotPayload }>>,
  apply: (changes) => actions.applyCloudChanges(changes),
  savePreferences: (input) => actions.saveCloudPreferences(input),
  fetchRecords: (entity, ids) => actions.fetchCloudRecords(entity, ids),
};
