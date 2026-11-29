import type { Metadata } from "next";
import { RecurrencesPage } from "@/features/recurrences/recurrences-page";
import { AREAS } from "@/lib/config/navigation";

export const metadata: Metadata = { title: AREAS.recurrences.label };

/** Static shell; recurrences are read and written on the client through the data layer. */
export default function Page() {
  return <RecurrencesPage />;
}
