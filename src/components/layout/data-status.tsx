"use client";

import { useEffect, useState } from "react";
import { onDataChanged } from "@/hooks/use-local-data";
import { es } from "@/lib/i18n/es";
import { cn } from "@/lib/utils/cn";
import { currentSessionInfo } from "@/services/cloud/data-session";

/**
 * Where the data on screen comes from (Step 16): the user's account in Supabase. Shows when the
 * working copy was loaded; never financial values.
 */
export function DataStatus({ className }: { className?: string }) {
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setLoadedAt(currentSessionInfo()?.loadedAt ?? null);
    read();
    return onDataChanged(read);
  }, []);
  return (
    <div className={cn("flex flex-col gap-0.5 px-2.5 pt-2 type-caption text-ink-2", className)} data-testid="data-status">
      <p className="flex items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-forest" />
        {es.cloudData.statusCloud}
      </p>
      {loadedAt && (
        <p className="pl-3">
          {es.cloudData.loadedAt}:{" "}
          {new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(loadedAt))}
        </p>
      )}
    </div>
  );
}
