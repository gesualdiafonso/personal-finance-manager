import type { CurrencyCode } from "@/domain/currency";
import { defaultExchangeSettings } from "@/domain/fx";
import { userProfileSchema, type ProfileEdit, type UserProfile } from "@/domain/profile";
import { financialSettingsSchema, type FinancialSettings } from "@/domain/schemas";
import { DEFAULT_FINANCIAL_SETTINGS } from "@/domain/settings";
import { AppError } from "@/lib/errors/app-error";
import { toIsoWithOffset } from "@/lib/formatting/date";
import type { LocalDb } from "@/services/storage/local-store";

/**
 * The signed-in user's global profile (D-AUTH-03, Step 16). Works on the data session's working
 * copy: a save writes the profile and FinancialSettings in ONE transaction, which the data layer
 * commits to Supabase (profiles + user_preferences + rate sets) before it becomes visible.
 */
export interface ProfileView {
  profile: UserProfile;
  /** From FinancialSettings — the single source of these values (D-AUTH-03). */
  preferredCurrency: CurrencyCode;
  timezone: string;
  numberFormat: string;
}

type Now = () => Date;
const iso = (d: Date) => toIsoWithOffset(d);

async function readSettings(db: LocalDb): Promise<FinancialSettings> {
  return (await db.get("settings", "financial"))?.settings ?? DEFAULT_FINANCIAL_SETTINGS;
}

/** The profile view of `userId` in the working copy. */
export async function loadSessionView(db: LocalDb, userId: string): Promise<ProfileView> {
  const profile = await db.get("profiles", userId);
  if (!profile) throw new AppError("NOT_FOUND", "Profile of the signed-in user not found");
  const settings = await readSettings(db);
  return { profile, preferredCurrency: settings.baseCurrency, timezone: settings.timezone, numberFormat: settings.numberFormat };
}

/** Settings with a new primary currency (and the secondary one enabled), validated. */
function settingsWith(settings: FinancialSettings, changes: { preferredCurrency?: CurrencyCode; secondaryCurrency?: CurrencyCode | null; timezone?: string; numberFormat?: string }): FinancialSettings {
  const next: FinancialSettings = {
    ...settings,
    ...(changes.preferredCurrency ? { baseCurrency: changes.preferredCurrency } : {}),
    ...(changes.timezone ? { timezone: changes.timezone } : {}),
    ...(changes.numberFormat ? { numberFormat: changes.numberFormat } : {}),
  };
  if (changes.secondaryCurrency) {
    const exchange = next.exchange ?? defaultExchangeSettings(next.baseCurrency);
    if (!exchange.enabledCurrencies.includes(changes.secondaryCurrency)) {
      next.exchange = { ...exchange, enabledCurrencies: [...exchange.enabledCurrencies, changes.secondaryCurrency] };
    }
  }
  const parsed = financialSettingsSchema.safeParse(next);
  if (!parsed.success) throw new AppError("VALIDATION_FAILED", "Invalid regional settings", { details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  return parsed.data;
}

export interface ProfileUpdate extends ProfileEdit {
  preferredCurrency: CurrencyCode;
  timezone: string;
  numberFormat: string;
}

/**
 * Saves the global profile. Personal fields go to the profile record; currency, time zone and
 * number format go to FinancialSettings — in ONE transaction, so both change or neither does.
 * Financial records are not touched (stored conversions keep their own currency and rate).
 */
export async function updateProfile(db: LocalDb, userId: string, update: ProfileUpdate, now: Now = () => new Date()): Promise<ProfileView> {
  const current = await db.get("profiles", userId);
  if (!current) throw new AppError("UNAUTHENTICATED", "No account");
  const parsed = userProfileSchema.safeParse({
    ...current,
    fullName: update.fullName,
    email: update.email.trim(),
    phone: update.phone.trim(),
    country: update.country,
    region: update.region,
    secondaryCurrency: update.secondaryCurrency,
    language: update.language,
    dateFormat: update.dateFormat,
    updatedAt: iso(now()),
  });
  if (!parsed.success) throw new AppError("VALIDATION_FAILED", "Invalid profile", { details: parsed.error.issues.map((i) => i.path.join(".")) });
  const settings = settingsWith(await readSettings(db), {
    preferredCurrency: update.preferredCurrency,
    secondaryCurrency: update.secondaryCurrency,
    timezone: update.timezone,
    numberFormat: update.numberFormat,
  });
  const tx = db.transaction(["profiles", "settings"], "readwrite");
  await Promise.all([tx.objectStore("profiles").put(parsed.data), tx.objectStore("settings").put({ key: "financial", settings })]);
  await tx.done;
  return { profile: parsed.data, preferredCurrency: settings.baseCurrency, timezone: settings.timezone, numberFormat: settings.numberFormat };
}
