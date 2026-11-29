import type { Metadata } from "next";
import { PageHeader } from "@/components/layout/page-header";
import { AboutBrand } from "@/features/settings/about-brand";
import { AppearanceSettings } from "@/features/settings/appearance-settings";
import { LocalDataPanel } from "@/features/settings/local-data-panel";
import { BackupPanel } from "@/features/settings/backup-panel";
import { CurrencySettings } from "@/features/exchange/currency-settings";
import { CloudStatus } from "@/features/settings/cloud-status";
import { EncryptionPanel } from "@/features/settings/encryption-panel";
import { AREAS } from "@/lib/config/navigation";
import { ProfileSummary } from "@/features/auth/profile-summary";

export const metadata: Metadata = { title: AREAS.settings.label };

/** Settings uses the "Formulário" archetype: explanation left (4 cols), controls right (6 cols). */
export default function SettingsPage() {
  return (
    <>
      <PageHeader title={AREAS.settings.label} />
      <ProfileSummary />
      <AppearanceSettings />
      <CurrencySettings />
      <CloudStatus />
      <EncryptionPanel />
      <LocalDataPanel />
      <BackupPanel />
      <AboutBrand />
    </>
  );
}
