import "@testing-library/jest-dom/vitest";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";
import { resetLocalDb } from "@/hooks/use-local-data";
import { configureDataTransport, openDataSession } from "@/services/cloud/data-session";
import { FakeCloud, TEST_USER_ID } from "./helpers/fake-cloud";
import { provisionTestKeys } from "./helpers/test-keys";

// jsdom has no <dialog> modal API: a minimal stand-in (open attribute + close event).
if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}

// jsdom has no matchMedia; tests set `prefers-color-scheme` through this flag.
const media = { dark: false };
(globalThis as { __prefersDark?: typeof media }).__prefersDark = media;
// Tests marked `@vitest-environment node` (server code) have no window/document.
const hasDom = typeof window !== "undefined";
if (hasDom) Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: query.includes("dark") ? media.dark : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }),
});

beforeEach(async () => {
  // A fresh, empty IndexedDB for every test (and no connection kept from the previous one).
  await resetLocalDb();
  globalThis.indexedDB = new IDBFactory();
  media.dark = false;
  if (!hasDom) return;
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  // Step 16: the app's data live in Supabase. Every test starts signed in as a fictitious user
  // whose (empty) account is served by an in-memory fake of the server side.
  const cloud = new FakeCloud();
  (globalThis as { __cloud?: FakeCloud }).__cloud = cloud;
  configureDataTransport(cloud.transport(TEST_USER_ID));
  // Step 18: the account's encryption keys are set up and unlocked (fast test provisioning).
  await provisionTestKeys(cloud, TEST_USER_ID);
  await openDataSession(TEST_USER_ID);
});

afterEach(() => {
  cleanup();
});
