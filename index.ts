import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Key, Text, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import puppeteer, { type Browser, type HTTPResponse, type Page } from "puppeteer-core";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30 * 1000;
const DEFAULT_POST_LOAD_WAIT_MS = 750;
const DEFAULT_SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const ID_ATTR = "data-pi-browse-id";
const REDACTED_ATTR = "data-pi-browse-redacted";
const REDACTED_TEXT = "[REDACTED]";
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const VISIBLE_BRACKETED_PASTE_START = "[200~";
const VISIBLE_BRACKETED_PASTE_END = "[201~";
const MAX_ACTIONABLE_ELEMENTS = 200;
const MAX_SESSION_SNAPSHOT_HISTORY = 5;
const TARGET_TEXT_BYTES = 24 * 1024;
const TARGET_JSON_BYTES = 45 * 1024;
const SESSION_CLEANUP_INTERVAL_MS = 30 * 1000;
const DEBUG_STATE_ENTRY = "browse-debug-config";
const SESSIONS_PANEL_STATE_ENTRY = "browse-sessions-panel-config";
const SESSIONS_WIDGET_ID = "browser-sessions";
const COLLAPSED_SESSIONS_LIMIT = 3;
const MIN_PUBLIC_ACTIONABLE_ELEMENTS = 25;
const MIN_PUBLIC_TEXT_BYTES = 4096;
const INTERACTION_SETTLE_TIMEOUT_MS = 1500;
const POST_NAVIGATION_SETTLE_TIMEOUT_MS = 3000;
const NAVIGATION_OBSERVER_TIMEOUT_MS = 5000;

const TIMEOUT_ENV_CONFIG = {
  browserIdle: { envName: "PI_BROWSE_BROWSER_IDLE_TIMEOUT_MS", fallback: DEFAULT_BROWSER_IDLE_TIMEOUT_MS },
  navigation: { envName: "PI_BROWSE_NAVIGATION_TIMEOUT_MS", fallback: DEFAULT_NAVIGATION_TIMEOUT_MS },
  postLoadWait: { envName: "PI_BROWSE_POST_LOAD_WAIT_MS", fallback: DEFAULT_POST_LOAD_WAIT_MS },
  session: { envName: "PI_BROWSE_SESSION_TIMEOUT_MS", fallback: DEFAULT_SESSION_TIMEOUT_MS },
} as const;

const BrowseParams = Type.Object({
  url: Type.String({ description: "HTTP or HTTPS URL to browse" }),
  sessionId: Type.Optional(Type.String({ description: "Optional browser session ID. Reuse it to keep an isolated tab." })),
  sessionName: Type.Optional(Type.String({ description: "Optional browser session name for easier tracking." })),
  sessionTimeoutMs: Type.Optional(
    Type.Number({ description: "Optional session idle timeout in milliseconds. 0 keeps the session until Pi exits." }),
  ),
});

const ActionType = StringEnum(["click", "fill", "secure_fill", "select", "check", "uncheck", "submit", "screenshot"] as const);
const ResponseModeEnum = StringEnum(["minimal", "delta", "full"] as const);

const BrowserActionParams = Type.Object({
  sessionId: Type.String({ description: "Browser session ID returned by browse." }),
  snapshotId: Type.Optional(Type.String({ description: "Latest live snapshot ID required when executing actions." })),
  inspectSnapshotId: Type.Optional(Type.String({ description: "Stored snapshot ID to inspect without executing actions." })),
  sessionTimeoutMs: Type.Optional(
    Type.Number({ description: "Optional session idle timeout override in milliseconds." }),
  ),
  responseMode: Type.Optional(ResponseModeEnum),
  actions: Type.Optional(
    Type.Array(
      Type.Object({
        type: ActionType,
        elementId: Type.Optional(Type.String({ description: "Element ID returned in actionableElements. Optional for screenshot." })),
        value: Type.Optional(Type.String({ description: "Value for fill/select actions." })),
        secretName: Type.Optional(Type.String({ description: "Keychain service name for secure_fill actions." })),
      }),
      { minItems: 1, description: "Actions to execute sequentially." },
    ),
  ),
});

type ActionKind = "click" | "fill" | "secure_fill" | "select" | "check" | "uncheck" | "submit" | "screenshot";
type ResponseMode = "minimal" | "delta" | "full";
type ElementKind = "field" | "button" | "link";

interface ActionableElement {
  id: string;
  kind: ElementKind;
  tag: string;
  text?: string;
  label?: string;
  name?: string;
  placeholder?: string;
  inputType?: string;
  href?: string;
  targetHint?: string;
  required?: boolean;
  checked?: boolean;
  value?: string;
  valueRedacted?: boolean;
  options?: Array<{ value: string; label: string; selected?: boolean }>;
}

type PublicActionableElement = Omit<ActionableElement, "href">;

interface SnapshotState {
  sessionId: string;
  snapshotId: string;
  finalUrl: string;
  title?: string;
  status?: number;
  metaDescription?: string;
  renderedText: string;
  textTruncation?: TruncationResult;
  textFullPath?: string;
  actionableElements: ActionableElement[];
  actionableElementsFullCount: number;
  actionableElementsReturnedCount: number;
  actionableElementsTruncated: boolean;
}

interface StoredSnapshotEntry {
  snapshot: SnapshotState;
  source: "browse" | "action";
  previousSnapshotId?: string;
  results?: BrowserActionResult[];
  stop?: "changed";
  next?: "per_action";
  screenshotPath?: string;
  createdAt: number;
}

interface BrowserSession {
  id: string;
  name?: string;
  page: Page;
  snapshot: SnapshotState | null;
  snapshotHistory: StoredSnapshotEntry[];
  lastUsedAt: number;
  timeoutMs: number;
  activeOps: number;
  queue: Promise<void>;
  secretValues: Set<string>;
}

interface PublicSnapshotResult {
  sessionId: string;
  sessionName?: string;
  snapshotId: string;
  url: string;
  title?: string;
  status?: number;
  metaDescription?: string;
  sessionTimeoutMs: number;
  text: string;
  textTruncated?: true;
  textFullPath?: string;
  textStats?: {
    outputLines: number;
    totalLines: number;
    outputBytes: number;
    totalBytes: number;
  };
  actionableElements: PublicActionableElement[];
  actionableElementsTruncated?: true;
  totalActionableElements?: number;
  returnedActionableElements?: number;
}

interface BrowserActionResult {
  index: number;
  type: ActionKind;
  elementId?: string;
  status: "ok" | "error";
  message?: string;
}

interface BrowserToolContextStats {
  contentBytes: number;
  contentLines: number;
}

type BrowserToolResultDetails = {
  sessionId: string;
  snapshotId: string;
  mode?: "execute" | "inspect";
  responseMode?: ResponseMode;
  title?: string;
  url?: string;
  textTruncated?: true;
  contextStats?: BrowserToolContextStats;
  stop?: string;
  results?: BrowserActionResult[];
} & Record<string, unknown>;

interface BrowseDebugState {
  enabled: boolean;
}

interface BrowseSessionsPanelState {
  expanded: boolean;
  visible: boolean;
}

function parseTimeoutMs(envName: string, fallback: number): number {
  const value = process.env[envName]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

type TimeoutConfigKey = keyof typeof TIMEOUT_ENV_CONFIG;

function getTimeoutMs(key: TimeoutConfigKey): number {
  const { envName, fallback } = TIMEOUT_ENV_CONFIG[key];
  return parseTimeoutMs(envName, fallback);
}

function normalizeSessionTimeoutMs(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return getTimeoutMs("session");
  }
  return value;
}

function getChromeExecutablePath(): string {
  const override = process.env.PI_BROWSE_CHROME_PATH?.trim();
  if (override) return override;

  const home = homedir();
  const candidates = process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        `${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        `${home}/Applications/Chromium.app/Contents/MacOS/Chromium`,
      ]
    : process.platform === "win32"
      ? [
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
          "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
          ...(process.env.LOCALAPPDATA
            ? [`${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`]
            : []),
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
        ];

  const executablePath = candidates.find((candidate) => existsSync(candidate));
  if (!executablePath) {
    throw new Error("Could not find Chrome/Chromium. Set PI_BROWSE_CHROME_PATH.");
  }
  return executablePath;
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[\t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function toPublicActionableElement(element: ActionableElement): PublicActionableElement {
  const { href: _href, ...publicElement } = element;
  return publicElement;
}

function tryParseHttpUrl(value: string | undefined): URL | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;

  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function shouldNavigateViaHref(href: string | undefined): boolean {
  return Boolean(tryParseHttpUrl(href));
}

async function writeTempFile(prefix: string, fileName: string, content: string): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), prefix));
  const outputPath = join(tempDir, fileName);
  await writeFile(outputPath, content, "utf8");
  return outputPath;
}

function buildTextStats(truncation?: TruncationResult) {
  if (!truncation?.truncated) return undefined;
  return {
    outputLines: truncation.outputLines,
    totalLines: truncation.totalLines,
    outputBytes: truncation.outputBytes,
    totalBytes: truncation.totalBytes,
  };
}

function stringifyDebugValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

function formatContextStats(stats?: BrowserToolContextStats): string {
  if (!stats) return "";
  return ` ctx=${formatSize(stats.contentBytes)}`;
}

function makeDebugPanel(
  theme: { fg: (...args: any[]) => string; bold: (text: string) => string },
  getSummary: () => string,
  debugLabel: string,
  getDebugValue: () => unknown,
  isDebugEnabled: () => boolean,
) {
  return {
    render(width: number): string[] {
      const summaryLines = wrapTextWithAnsi(getSummary(), width);
      if (!isDebugEnabled()) return summaryLines;

      const debugHeader = theme.fg("warning", theme.bold(debugLabel));
      const debugBody = theme.fg("toolOutput", stringifyDebugValue(getDebugValue()));
      return [...summaryLines, "", ...wrapTextWithAnsi(debugHeader, width), ...wrapTextWithAnsi(debugBody, width)];
    },
    invalidate() {},
  };
}

function elementFingerprint(element: ActionableElement): string {
  return [
    element.kind,
    element.tag,
    element.inputType ?? "",
    element.name ?? "",
    element.label ?? "",
    element.text ?? "",
    element.placeholder ?? "",
    element.href ?? "",
    element.targetHint ?? "",
    element.required ? "1" : "0",
    element.options?.map((option) => `${option.value}:${option.label}`).join("|") ?? "",
  ].join("\u001f");
}

function snapshotActionSignature(snapshot: SnapshotState): string {
  return [snapshot.finalUrl, String(snapshot.actionableElementsFullCount), snapshot.actionableElements.map(elementFingerprint).join("\u001e")].join("\u001d");
}

function idsMayBeStale(previous: SnapshotState, next: SnapshotState): boolean {
  return snapshotActionSignature(previous) !== snapshotActionSignature(next);
}

type SecureFillResolution = {
  value: string;
  source: "keychain" | "one-time";
  secretName?: string;
};

function actionRequiresElementId(type: ActionKind): boolean {
  return type !== "screenshot";
}

function actionRequiresValue(type: ActionKind): boolean {
  return type === "fill" || type === "select";
}

function actionRequiresSecretName(type: ActionKind): boolean {
  return type === "secure_fill";
}

function addRedactionToken(tokens: Set<string>, token: string) {
  if (!token) return;
  tokens.add(token);

  if (token.includes("%")) {
    tokens.add(token.replace(/%[0-9A-F]{2}/g, (match) => match.toLowerCase()));
    tokens.add(token.replace(/%[0-9a-f]{2}/g, (match) => match.toUpperCase()));
  }
}

function buildFormUrlEncodedValue(value: string): string {
  return new URLSearchParams([["v", value]]).toString().slice(2);
}

function stripBracketedPasteWrapper(value: string, start: string, end: string): string {
  return value.startsWith(start) && value.endsWith(end) && value.length >= start.length + end.length
    ? value.slice(start.length, value.length - end.length)
    : value;
}

function normalizeMaskedSecretValue(value: string): string {
  let next = value.split(BRACKETED_PASTE_START).join("").split(BRACKETED_PASTE_END).join("");
  next = stripBracketedPasteWrapper(next, VISIBLE_BRACKETED_PASTE_START, VISIBLE_BRACKETED_PASTE_END);
  return next;
}

function splitPendingBracketedPasteSequence(value: string): { complete: string; pending: string } {
  const sequences = [BRACKETED_PASTE_START, BRACKETED_PASTE_END] as const;
  const maxSuffixLength = Math.min(Math.max(...sequences.map((sequence) => sequence.length)) - 1, value.length);

  for (let suffixLength = maxSuffixLength; suffixLength > 0; suffixLength -= 1) {
    const suffix = value.slice(-suffixLength);
    if (sequences.some((sequence) => sequence.startsWith(suffix))) {
      return {
        complete: value.slice(0, -suffixLength),
        pending: suffix,
      };
    }
  }

  return { complete: value, pending: "" };
}

function normalizeMaskedSecretChunk(
  data: string,
  pendingSequence: string,
): { text: string; pendingSequence: string } {
  const combined = `${pendingSequence}${data}`;
  const { complete, pending } = splitPendingBracketedPasteSequence(combined);
  const withoutPasteMarkers = normalizeMaskedSecretValue(complete);
  const sanitized = withoutPasteMarkers.replace(/[\r\n]+/g, "").replace(/[\u0000-\u001f\u007f]/g, "");
  return {
    text: sanitized,
    pendingSequence: pending,
  };
}

function buildSecretRedactionTokens(secretValues: Iterable<string>): string[] {
  const tokens = new Set<string>();

  for (const secret of secretValues) {
    const candidates = new Set([secret, normalizeMaskedSecretValue(secret)].filter(Boolean));

    for (const candidate of candidates) {
      addRedactionToken(tokens, candidate);

      try {
        const encodedComponent = encodeURIComponent(candidate);
        addRedactionToken(tokens, encodedComponent);
        addRedactionToken(tokens, encodedComponent.replace(/%20/g, "+"));
        addRedactionToken(tokens, encodedComponent.replace(/~/g, "%7E"));
        addRedactionToken(tokens, encodeURI(candidate));
        addRedactionToken(tokens, buildFormUrlEncodedValue(candidate));
      } catch {
        // Ignore encoding failures for malformed strings.
      }
    }
  }

  return [...tokens].filter(Boolean).sort((a, b) => b.length - a.length);
}

function redactString(value: string, redactionTokens: string[]): string {
  let next = value;
  for (const token of redactionTokens) {
    if (!token || !next.includes(token)) continue;
    next = next.split(token).join(REDACTED_TEXT);
  }
  return next;
}

function redactOptionalString(value: string | undefined, redactionTokens: string[]): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactString(value, redactionTokens);
  return redacted || undefined;
}

function redactActionableElement(element: ActionableElement, redactionTokens: string[]): ActionableElement {
  if (redactionTokens.length === 0) return element;

  const redactedValue = typeof element.value === "string" ? redactString(element.value, redactionTokens) : undefined;
  return {
    ...element,
    text: redactOptionalString(element.text, redactionTokens),
    label: redactOptionalString(element.label, redactionTokens),
    name: redactOptionalString(element.name, redactionTokens),
    placeholder: redactOptionalString(element.placeholder, redactionTokens),
    href: redactOptionalString(element.href, redactionTokens),
    targetHint: redactOptionalString(element.targetHint, redactionTokens),
    value: redactedValue,
    valueRedacted: element.valueRedacted || (typeof element.value === "string" && redactedValue !== element.value) || undefined,
    options: element.options?.map((option) => ({
      value: redactString(option.value, redactionTokens),
      label: redactString(option.label, redactionTokens),
      selected: option.selected,
    })),
  };
}

async function readMacOsKeychainSecret(secretName: string): Promise<string> {
  const trimmed = secretName.trim();
  if (!trimmed) throw new Error("secure_fill requires a non-empty secretName");
  if (process.platform !== "darwin") throw new Error("secure_fill is only supported on macOS");

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", trimmed],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, commandStdout) => {
        if (error) {
          reject(new Error(`Keychain lookup failed for service \"${trimmed}\"`));
          return;
        }
        resolve(commandStdout);
      },
    );
  });

  const value = stdout.replace(/\r?\n$/, "");
  if (!value) throw new Error(`Keychain service \"${trimmed}\" resolved to an empty value`);
  return value;
}

function describeSecureFillTarget(metadata: ActionableElement | undefined, elementId: string): string {
  const label = metadata?.label?.trim() || metadata?.name?.trim() || metadata?.placeholder?.trim() || metadata?.text?.trim();
  return label ? `\"${label}\"` : elementId;
}

function describeSecureFillPage(url: string | undefined): string {
  const parsed = tryParseHttpUrl(url);
  if (parsed) return parsed.host;
  const trimmed = url?.trim();
  return trimmed || "the current page";
}

async function promptMaskedSecretInput(
  ctx: ExtensionContext,
  title: string,
  message: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!ctx.hasUI) return undefined;

  return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
    let value = "";
    let pendingPasteSequence = "";
    let cachedLines: string[] | undefined;
    let settled = false;

    const finish = (result: string | undefined) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      done(result);
    };

    const onAbort = () => finish(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });

    const refresh = () => {
      cachedLines = undefined;
      tui.requestRender();
    };

    const appendPrintable = (data: string) => {
      const normalized = normalizeMaskedSecretChunk(data, pendingPasteSequence);
      pendingPasteSequence = normalized.pendingSequence;
      if (!normalized.text) return;
      value += normalized.text;
      refresh();
    };

    return {
      render(width: number): string[] {
        if (cachedLines) return cachedLines;

        const masked = value.length > 0 ? `${"•".repeat(Math.min(value.length, 32))}${value.length > 32 ? "…" : ""}` : theme.fg("dim", "<empty>");
        const lines = [
          ...wrapTextWithAnsi(theme.fg("accent", theme.bold(title)), width),
          "",
          ...wrapTextWithAnsi(message, width),
          "",
          ...wrapTextWithAnsi(`${theme.bold("Value:")} ${masked}`, width),
          "",
          ...wrapTextWithAnsi(theme.fg("dim", "Type to enter • Enter to submit • Backspace to delete • Esc to cancel"), width),
        ];

        cachedLines = lines;
        return lines;
      },
      invalidate() {
        cachedLines = undefined;
      },
      handleInput(data: string) {
        if (matchesKey(data, Key.escape) || matchesKey(data, "ctrl+c")) {
          finish(undefined);
          return;
        }
        if (matchesKey(data, Key.enter)) {
          const normalizedValue = normalizeMaskedSecretValue(value);
          if (normalizedValue.length > 0) finish(normalizedValue);
          return;
        }
        if (matchesKey(data, Key.backspace)) {
          if (value.length > 0) {
            value = value.slice(0, -1);
            refresh();
          }
          return;
        }
        appendPrintable(data);
      },
      dispose() {
        signal?.removeEventListener("abort", onAbort);
      },
    };
  });
}

async function resolveSecureFillValue(
  ctx: ExtensionContext,
  requestedSecretName: string,
  signal?: AbortSignal,
): Promise<SecureFillResolution | null> {
  let secretName = requestedSecretName.trim();

  while (secretName) {
    if (signal?.aborted) return null;

    try {
      return {
        value: await readMacOsKeychainSecret(secretName),
        source: "keychain",
        secretName,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!ctx.hasUI) throw new Error(message);

      ctx.ui.notify(message, "warning");

      while (true) {
        const choice = await ctx.ui.select(
          `secure_fill could not resolve \"${secretName}\"`,
          ["Retry service name", "Enter one-time value", "Cancel"],
          { signal },
        );

        if (!choice || choice === "Cancel") return null;

        if (choice === "Retry service name") {
          const nextSecretName = await ctx.ui.input("Keychain service name", secretName, { signal });
          if (typeof nextSecretName === "string" && nextSecretName.trim()) {
            secretName = nextSecretName.trim();
            break;
          }
          continue;
        }

        const oneTimeValue = await promptMaskedSecretInput(
          ctx,
          "One-time secure_fill value",
          "Enter a local one-time password. It stays in this Pi session only and is not sent to the model.",
          signal,
        );
        const normalizedOneTimeValue = typeof oneTimeValue === "string" ? normalizeMaskedSecretValue(oneTimeValue) : undefined;
        if (typeof normalizedOneTimeValue === "string" && normalizedOneTimeValue.length > 0) {
          return {
            value: normalizedOneTimeValue,
            source: "one-time",
            secretName,
          };
        }
      }
    }
  }

  return null;
}

async function confirmSecureFill(
  ctx: ExtensionContext,
  action: PendingBrowserAction,
  metadata: ActionableElement | undefined,
  currentUrl: string | undefined,
  resolution: SecureFillResolution,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!ctx.hasUI) return false;

  const source = resolution.source === "keychain"
    ? `Keychain service \"${resolution.secretName ?? action.secretName ?? ""}\"`
    : `a one-time local value for \"${action.secretName ?? resolution.secretName ?? ""}\"`;

  return ctx.ui.confirm(
    "Allow secure_fill?",
    [
      `Page: ${describeSecureFillPage(currentUrl)}`,
      `Field: ${describeSecureFillTarget(metadata, action.elementId ?? "current field")}`,
      `Source: ${source}`,
      "",
      "The value stays out of tool output, but the current page will receive it if you continue.",
    ].join("\n"),
    { signal },
  );
}

function addSessionSecretValue(session: BrowserSession, secretValue: string) {
  if (secretValue) session.secretValues.add(secretValue);
  const normalizedSecretValue = normalizeMaskedSecretValue(secretValue);
  if (normalizedSecretValue) session.secretValues.add(normalizedSecretValue);
}

function normalizeResponseMode(value?: string): ResponseMode {
  return value === "delta" || value === "full" ? value : "minimal";
}

async function waitForPageQuiet(page: Page, timeoutMs: number, postLoadWaitMs: number) {
  await page.waitForNetworkIdle({ idleTime: 500, timeout: timeoutMs }).catch(() => undefined);
  if (postLoadWaitMs > 0) await new Promise((resolve) => setTimeout(resolve, postLoadWaitMs));
}

async function performClickAndWait(page: Page, click: () => Promise<void>, navigationTimeoutMs: number, postLoadWaitMs: number) {
  const navigationPromise = page
    .waitForNavigation({ waitUntil: "networkidle2", timeout: Math.min(navigationTimeoutMs, NAVIGATION_OBSERVER_TIMEOUT_MS) })
    .catch(() => undefined);
  await click();
  await navigationPromise;
  await waitForPageQuiet(page, Math.min(navigationTimeoutMs, POST_NAVIGATION_SETTLE_TIMEOUT_MS), postLoadWaitMs);
}

async function getElementHandle(page: Page, elementId: string) {
  return page.$(`[${ID_ATTR}="${elementId}"]`);
}

type PendingBrowserAction = { type: ActionKind; elementId?: string; value?: string; secretName?: string };

type BrowserElementHandle = NonNullable<Awaited<ReturnType<typeof getElementHandle>>>;

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) throw new Error(message);
}

function indexActionableElements(snapshot: SnapshotState): Map<string, ActionableElement> {
  return new Map(snapshot.actionableElements.map((element) => [element.id, element]));
}

function makeActionResult(index: number, action: PendingBrowserAction, status: BrowserActionResult["status"], message?: string): BrowserActionResult {
  return { index, type: action.type, elementId: action.elementId, status, message };
}

async function setElementValue(page: Page, handle: BrowserElementHandle, elementId: string, value: string, markRedacted = false) {
  await page.evaluate(
    ({ elementId, idAttr, redactedAttr, markRedacted }) => {
      const el = document.querySelector(`[${idAttr}="${elementId}"]`);
      if (!el) throw new Error("Element not found");
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new Error("fill requires an input or textarea");
      if (markRedacted) {
        if (!(el instanceof HTMLInputElement) || (el.type || "").toLowerCase() !== "password") {
          throw new Error("secure_fill requires a password input");
        }
        el.setAttribute(redactedAttr, "1");
      }
      el.focus();
    },
    { elementId, idAttr: ID_ATTR, redactedAttr: REDACTED_ATTR, markRedacted },
  );

  await handle.click({ clickCount: 1 });

  const selectAllModifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.down(selectAllModifier);
  await page.keyboard.press("KeyA");
  await page.keyboard.up(selectAllModifier);
  await page.keyboard.press("Backspace");

  if (value) {
    await handle.type(value, { delay: 20 });
  }

  await page.evaluate(
    ({ elementId, idAttr }) => {
      const el = document.querySelector(`[${idAttr}="${elementId}"]`);
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new Error("fill requires an input or textarea");
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { elementId, idAttr: ID_ATTR },
  );
}

async function setElementChecked(page: Page, elementId: string, checked: boolean) {
  await page.evaluate(
    ({ elementId, checked, idAttr }) => {
      const el = document.querySelector(`[${idAttr}="${elementId}"]`);
      if (!(el instanceof HTMLInputElement)) {
        throw new Error(`${checked ? "check" : "uncheck"} requires a checkbox${checked ? " or radio" : ""} input`);
      }

      const inputType = (el.type || "").toLowerCase();
      if (checked) {
        if (!["checkbox", "radio"].includes(inputType)) {
          throw new Error("check requires a checkbox or radio input");
        }
      } else if (inputType !== "checkbox") {
        throw new Error("uncheck requires a checkbox input");
      }

      el.checked = checked;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { elementId, checked, idAttr: ID_ATTR },
  );
}

async function submitElementForm(page: Page, elementId: string) {
  await page.evaluate(
    ({ elementId, idAttr }) => {
      const el = document.querySelector(`[${idAttr}="${elementId}"]`);
      if (!(el instanceof HTMLElement)) throw new Error("submit target not found");
      const form = el.closest("form");
      if (!(form instanceof HTMLFormElement)) throw new Error("submit requires an element inside a form");
      form.requestSubmit();
    },
    { elementId, idAttr: ID_ATTR },
  );
}

async function captureFullPageScreenshot(page: Page, sessionId: string, snapshotId: string): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-browse-shot-"));
  const outputPath = join(tempDir, `${sessionId}-${snapshotId}.png`);
  await page.screenshot({ path: outputPath, fullPage: true, type: "png" });
  return outputPath;
}

async function executeSettledAction(page: Page, action: () => Promise<void>, postLoadWaitMs: number): Promise<void> {
  await action();
  await waitForPageQuiet(page, INTERACTION_SETTLE_TIMEOUT_MS, postLoadWaitMs);
}

async function executeBrowserAction(
  page: Page,
  action: PendingBrowserAction,
  handle: BrowserElementHandle,
  metadata: ActionableElement | undefined,
  navigationTimeoutMs: number,
  postLoadWaitMs: number,
): Promise<HTTPResponse | null> {
  switch (action.type) {
    case "click": {
      if (metadata?.kind === "link" && metadata.href && !metadata.href.includes(REDACTED_TEXT) && shouldNavigateViaHref(metadata.href)) {
        const response = await page.goto(metadata.href, { waitUntil: "networkidle2", timeout: navigationTimeoutMs });
        await waitForPageQuiet(page, Math.min(navigationTimeoutMs, POST_NAVIGATION_SETTLE_TIMEOUT_MS), postLoadWaitMs);
        return response;
      }

      await performClickAndWait(page, () => handle.click(), navigationTimeoutMs, postLoadWaitMs);
      return null;
    }

    case "fill":
      await executeSettledAction(page, () => setElementValue(page, handle, action.elementId!, action.value!), postLoadWaitMs);
      return null;

    case "secure_fill":
      await executeSettledAction(page, () => setElementValue(page, handle, action.elementId!, action.value!, true), postLoadWaitMs);
      return null;

    case "select":
      await executeSettledAction(page, () => page.select(`[${ID_ATTR}="${action.elementId!}"]`, action.value!).then(() => undefined), postLoadWaitMs);
      return null;

    case "check":
      await executeSettledAction(page, () => setElementChecked(page, action.elementId!, true), postLoadWaitMs);
      return null;

    case "uncheck":
      await executeSettledAction(page, () => setElementChecked(page, action.elementId!, false), postLoadWaitMs);
      return null;

    case "submit":
      await performClickAndWait(page, () => submitElementForm(page, action.elementId!), navigationTimeoutMs, postLoadWaitMs);
      return null;

    case "screenshot":
      throw new Error("screenshot is handled separately");
  }
}

async function extractSnapshot(
  page: Page,
  response: HTTPResponse | null,
  sessionId: string,
  snapshotId: string,
  secretValues: Iterable<string> = [],
): Promise<SnapshotState> {
  const extracted = await page.evaluate(
    ({ snapshotId, idAttr, maxElements, redactedAttr }) => {
      type ActionableElement = {
        id: string;
        kind: "field" | "button" | "link";
        tag: string;
        text?: string;
        label?: string;
        name?: string;
        placeholder?: string;
        inputType?: string;
        href?: string;
        targetHint?: string;
        required?: boolean;
        checked?: boolean;
        value?: string;
        valueRedacted?: boolean;
        options?: Array<{ value: string; label: string; selected?: boolean }>;
      };

      const root = document.documentElement;
      root.querySelectorAll(`[${idAttr}]`).forEach((el) => el.removeAttribute(idAttr));

      const allCandidates = Array.from(
        root.querySelectorAll(
          [
            "input:not([type='hidden'])",
            "textarea",
            "select",
            "button",
            "input[type='button']",
            "input[type='submit']",
            "input[type='reset']",
            "a[href]",
            "[role='button']",
            "[role='link']",
            "[role='checkbox']",
            "[role='radio']",
            "[role='switch']",
            "[role='textbox']",
            "[role='searchbox']",
            "[role='combobox']",
            "[role='option']",
            "[role='menuitem']",
            "[role='menuitemcheckbox']",
            "[role='menuitemradio']",
          ].join(","),
        ),
      ) as Array<HTMLElement>;

      const seen = new Set<Element>();
      const elements: ActionableElement[] = [];

      function isEnabled(el: Element): boolean {
        const htmlEl = el as HTMLElement;
        if (!htmlEl.isConnected || htmlEl.hidden) return false;
        if (htmlEl.getAttribute("aria-hidden") === "true" || htmlEl.getAttribute("aria-disabled") === "true") return false;
        if ("disabled" in htmlEl && (htmlEl as HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement).disabled) return false;
        const style = window.getComputedStyle(htmlEl);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
        if (style.opacity === "0" || style.pointerEvents === "none") return false;
        return true;
      }

      function isVisibleEnough(el: Element): boolean {
        const htmlEl = el as HTMLElement;
        const rect = htmlEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return true;
        const style = window.getComputedStyle(htmlEl);
        if (style.overflow === "hidden") return false;
        return Boolean(htmlEl.innerText?.trim() || htmlEl.getAttribute("aria-label") || htmlEl.getAttribute("placeholder"));
      }

      function textOf(el: Element): string | undefined {
        const text = (el as HTMLElement).innerText || el.textContent || "";
        const normalized = text.replace(/\s+/g, " ").trim();
        return normalized || undefined;
      }

      function resolveLabel(el: Element): string | undefined {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          const labels = Array.from(el.labels || []).map((label) => textOf(label)).filter(Boolean) as string[];
          if (labels.length > 0) return labels.join(" ");
        }

        const ariaLabel = el.getAttribute("aria-label")?.trim();
        if (ariaLabel) return ariaLabel;

        const labelledBy = el.getAttribute("aria-labelledby")?.trim();
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id))
            .filter(Boolean)
            .map((node) => textOf(node as Element))
            .filter(Boolean)
            .join(" ");
          if (text) return text;
        }

        const placeholder = (el as HTMLInputElement | HTMLTextAreaElement).placeholder?.trim();
        if (placeholder) return placeholder;

        const title = el.getAttribute("title")?.trim();
        if (title) return title;

        const name = (el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).name?.trim();
        if (name) return name;

        const wrappingLabel = el.closest("label");
        if (wrappingLabel) {
          const text = textOf(wrappingLabel);
          if (text) return text;
        }

        const previous = el.previousElementSibling;
        if (previous && ["label", "span", "div", "p"].includes(previous.tagName.toLowerCase())) {
          const previousText = textOf(previous);
          if (previousText) return previousText;
        }

        return undefined;
      }

      function roleOf(el: Element): string | undefined {
        const role = el.getAttribute("role")?.trim().toLowerCase();
        return role || undefined;
      }

      function kindFor(el: Element): "field" | "button" | "link" | null {
        if (el instanceof HTMLAnchorElement) return "link";
        if (el instanceof HTMLButtonElement) return "button";
        if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) return "field";
        if (el instanceof HTMLInputElement) {
          const inputType = (el.type || "text").toLowerCase();
          return ["button", "submit", "reset"].includes(inputType) ? "button" : "field";
        }

        const role = roleOf(el);
        if (!role) return null;
        if (role === "link") return "link";
        if (["button", "combobox", "option", "menuitem", "menuitemcheckbox", "menuitemradio"].includes(role)) return "button";
        if (["textbox", "searchbox", "checkbox", "radio", "switch"].includes(role)) return "field";
        return null;
      }

      function buildTargetHint(href: string): string | undefined {
        const trimmed = href.trim();
        if (!trimmed) return undefined;
        const normalized = trimmed.toLowerCase();
        if (normalized.startsWith("javascript:")) return undefined;
        if (normalized === "void(0)" || normalized === "javascript:void(0)" || normalized === "javascript: void(0)") return undefined;

        try {
          const url = new URL(trimmed, location.href);
          if (!["http:", "https:"].includes(url.protocol)) return undefined;

          const sameOrigin = url.origin === location.origin;
          const path = url.pathname || "/";
          const base = sameOrigin
            ? path && path !== "/"
              ? path
              : url.hash || "/"
            : `${url.host}${path === "/" ? "" : path}`;
          return base.length > 80 ? `${base.slice(0, 77)}...` : base;
        } catch {
          return undefined;
        }
      }

      function createElementBase(el: Element, index: number) {
        const kind = kindFor(el);
        if (!kind) return undefined;

        const id = `el_${index + 1}`;
        el.setAttribute(idAttr, id);
        return { id, kind, tag: el.tagName.toLowerCase() };
      }

      function buildLinkElement(base: { id: string; kind: "link"; tag: string }, el: Element): ActionableElement {
        return {
          ...base,
          text: textOf(el),
          label: resolveLabel(el),
          href: el instanceof HTMLAnchorElement ? el.href : undefined,
          targetHint: el instanceof HTMLAnchorElement ? buildTargetHint(el.href) : undefined,
        };
      }

      function buildButtonElement(base: { id: string; kind: "button"; tag: string }, el: Element): ActionableElement {
        const role = roleOf(el);
        return {
          ...base,
          text: textOf(el) || (el instanceof HTMLInputElement ? el.value : "") || el.getAttribute("aria-label") || undefined,
          label: resolveLabel(el),
          inputType: el instanceof HTMLInputElement ? (el.type || "button").toLowerCase() : role,
          checked: el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-checked") === "true" ? true : undefined,
        };
      }

      function buildSelectElement(base: { id: string; kind: "field"; tag: string }, el: HTMLSelectElement): ActionableElement {
        return {
          ...base,
          label: resolveLabel(el),
          name: el.name || undefined,
          inputType: el.multiple ? "select-multiple" : "select-one",
          required: el.required || undefined,
          value: el.value || undefined,
          options: Array.from(el.options).slice(0, 50).map((option) => ({
            value: option.value,
            label: option.label || option.text,
            selected: option.selected || undefined,
          })),
        };
      }

      function buildFieldElement(base: { id: string; kind: "field"; tag: string }, el: Element): ActionableElement {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const inputType = el instanceof HTMLInputElement ? (el.type || "text").toLowerCase() : "textarea";
          const element: ActionableElement = {
            ...base,
            label: resolveLabel(el),
            name: el.name || undefined,
            placeholder: el.placeholder || undefined,
            inputType,
            required: el.required || undefined,
            value: inputType === "password" ? undefined : el.value || undefined,
            valueRedacted: el.hasAttribute(redactedAttr) || undefined,
          };
          if (inputType === "checkbox" || inputType === "radio") element.checked = (el as HTMLInputElement).checked;
          return element;
        }

        const role = roleOf(el);
        return {
          ...base,
          label: resolveLabel(el),
          inputType: role,
          required: el.getAttribute("aria-required") === "true" ? true : undefined,
          checked: el.getAttribute("aria-checked") === "true" ? true : undefined,
          value: el.getAttribute("aria-valuetext")?.trim() || textOf(el),
        };
      }

      function buildElement(el: Element, index: number): ActionableElement | null {
        const base = createElementBase(el, index);
        if (!base) return null;

        if (base.kind === "link") {
          return buildLinkElement(base as { id: string; kind: "link"; tag: string }, el);
        }
        if (base.kind === "button") {
          return buildButtonElement(base as { id: string; kind: "button"; tag: string }, el);
        }
        if (el instanceof HTMLSelectElement) {
          return buildSelectElement(base as { id: string; kind: "field"; tag: string }, el);
        }
        return buildFieldElement(base as { id: string; kind: "field"; tag: string }, el);
      }

      let index = 0;
      for (const candidate of allCandidates) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (!isEnabled(candidate) || !isVisibleEnough(candidate)) continue;
        const element = buildElement(candidate, index);
        if (!element) continue;
        elements.push(element);
        index += 1;
      }

      const priority = { field: 0, button: 1, link: 2 } as const;
      const sorted = elements.sort((a, b) => priority[a.kind] - priority[b.kind]);
      const returned = sorted.slice(0, maxElements);
      const renderedText = (document.body?.innerText || document.documentElement?.innerText || "").replace(/\r\n?/g, "\n");

      return {
        snapshotId,
        finalUrl: location.href,
        title: document.title?.trim() || undefined,
        metaDescription: document.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() || undefined,
        renderedText,
        actionableElements: returned,
        actionableElementsFullCount: sorted.length,
        actionableElementsReturnedCount: returned.length,
        actionableElementsTruncated: sorted.length > returned.length,
      };
    },
    { snapshotId, idAttr: ID_ATTR, maxElements: MAX_ACTIONABLE_ELEMENTS, redactedAttr: REDACTED_ATTR },
  );

  const redactionTokens = buildSecretRedactionTokens(secretValues);
  const normalizedText = normalizeText(redactString(extracted.renderedText, redactionTokens));
  const textTruncation = truncateHead(normalizedText, { maxLines: DEFAULT_MAX_LINES, maxBytes: TARGET_TEXT_BYTES });
  let textFullPath: string | undefined;
  if (textTruncation.truncated) {
    textFullPath = await writeTempFile("pi-browse-", `${sessionId}-${snapshotId}.txt`, normalizedText);
  }

  return {
    sessionId,
    snapshotId: extracted.snapshotId,
    finalUrl: redactString(extracted.finalUrl, redactionTokens),
    title: redactOptionalString(extracted.title, redactionTokens),
    status: response?.status(),
    metaDescription: redactOptionalString(extracted.metaDescription, redactionTokens),
    renderedText: normalizedText,
    textTruncation,
    textFullPath,
    actionableElements: (extracted.actionableElements as ActionableElement[]).map((element) => redactActionableElement(element, redactionTokens)),
    actionableElementsFullCount: extracted.actionableElementsFullCount,
    actionableElementsReturnedCount: extracted.actionableElementsReturnedCount,
    actionableElementsTruncated: extracted.actionableElementsTruncated,
  };
}

export default function browseTool(pi: ExtensionAPI) {
  let browser: Browser | null = null;
  let browserPromise: Promise<Browser> | null = null;
  let browserCloseTimer: NodeJS.Timeout | null = null;
  let sessionCounter = 0;
  let snapshotCounter = 0;
  let debugPanelsEnabled = false;
  let sessionsPanelExpanded = false;
  let sessionsPanelVisible = false;
  let lastUiContext: ExtensionContext | null = null;
  const sessions = new Map<string, BrowserSession>();
  const cleanupTimer = setInterval(() => {
    void cleanupExpiredSessions();
  }, SESSION_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();

  function nextSessionId() {
    sessionCounter += 1;
    return `s${sessionCounter}`;
  }

  function nextSnapshotId() {
    snapshotCounter += 1;
    return `snap_${snapshotCounter}`;
  }

  function clearBrowserCloseTimer() {
    if (browserCloseTimer) {
      clearTimeout(browserCloseTimer);
      browserCloseTimer = null;
    }
  }

  function totalActiveOps() {
    return [...sessions.values()].reduce((sum, session) => sum + session.activeOps, 0);
  }

  function scheduleBrowserCloseIfIdle() {
    clearBrowserCloseTimer();
    if (sessions.size > 0 || totalActiveOps() > 0) return;

    const timeoutMs = getTimeoutMs("browserIdle");
    if (timeoutMs === 0) return;

    browserCloseTimer = setTimeout(() => {
      void closeBrowser();
    }, timeoutMs);
    browserCloseTimer.unref?.();
  }

  async function closeBrowser() {
    clearBrowserCloseTimer();
    const currentBrowser = browser;
    browser = null;
    browserPromise = null;
    sessions.clear();
    renderSessionsWidget();
    if (currentBrowser) {
      try {
        await currentBrowser.close();
      } catch {
        // Ignore shutdown errors.
      }
    }
  }

  async function closeSession(sessionId: string): Promise<boolean> {
    const session = sessions.get(sessionId);
    if (!session) return false;
    sessions.delete(sessionId);
    renderSessionsWidget();
    try {
      if (!session.page.isClosed()) await session.page.close();
    } catch {
      // Ignore close errors.
    }
    scheduleBrowserCloseIfIdle();
    return true;
  }

  async function closeAllSessions(): Promise<number> {
    const ids = [...sessions.keys()];
    await Promise.all(ids.map((id) => closeSession(id)));
    scheduleBrowserCloseIfIdle();
    return ids.length;
  }

  async function cleanupExpiredSessions() {
    const now = Date.now();
    const expired = [...sessions.values()]
      .filter((session) => session.activeOps === 0)
      .filter((session) => session.timeoutMs > 0 && now - session.lastUsedAt >= session.timeoutMs)
      .map((session) => session.id);

    for (const sessionId of expired) {
      await closeSession(sessionId);
    }
  }

  async function getBrowserInstance(): Promise<Browser> {
    clearBrowserCloseTimer();
    if (browser?.connected) return browser;

    if (!browserPromise) {
      browserPromise = puppeteer.launch({
        executablePath: getChromeExecutablePath(),
        headless: true,
        args: [
          "--disable-background-networking",
          "--disable-background-timer-throttling",
          "--disable-breakpad",
          "--disable-default-apps",
          "--disable-dev-shm-usage",
          "--disable-extensions",
          "--disable-renderer-backgrounding",
          "--disable-sync",
          "--metrics-recording-only",
          "--mute-audio",
          "--no-default-browser-check",
          "--no-first-run",
        ],
      });

      browserPromise
        .then((launchedBrowser) => {
          browser = launchedBrowser;
          launchedBrowser.on("disconnected", () => {
            browser = null;
            browserPromise = null;
            sessions.clear();
            clearBrowserCloseTimer();
          });
        })
        .catch(() => {
          browser = null;
          browserPromise = null;
          clearBrowserCloseTimer();
        });
    }

    return browserPromise;
  }

  function touchSession(session: BrowserSession, timeoutOverride?: number, nameOverride?: string) {
    session.lastUsedAt = Date.now();
    if (typeof timeoutOverride === "number") session.timeoutMs = normalizeSessionTimeoutMs(timeoutOverride);
    if (nameOverride) session.name = nameOverride;
    clearBrowserCloseTimer();
    renderSessionsWidget();
  }

  async function getOrCreateSession(sessionId?: string, sessionName?: string, sessionTimeoutMs?: number): Promise<BrowserSession> {
    await cleanupExpiredSessions();
    const id = sessionId?.trim() || nextSessionId();
    const existing = sessions.get(id);
    if (existing && !existing.page.isClosed()) {
      touchSession(existing, sessionTimeoutMs, sessionName);
      return existing;
    }

    if (existing) {
      sessions.delete(id);
    }

    const activeBrowser = await getBrowserInstance();
    const page = await activeBrowser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setUserAgent("Mozilla/5.0 (compatible; PiBrowseTool/1.0; +https://shittycodingagent.ai)");

    const session: BrowserSession = {
      id,
      name: sessionName?.trim() || undefined,
      page,
      snapshot: null,
      snapshotHistory: [],
      lastUsedAt: Date.now(),
      timeoutMs: normalizeSessionTimeoutMs(sessionTimeoutMs),
      activeOps: 0,
      queue: Promise.resolve(),
      secretValues: new Set<string>(),
    };

    page.on("close", () => {
      if (sessions.get(id)?.page === page) {
        sessions.delete(id);
        renderSessionsWidget();
        scheduleBrowserCloseIfIdle();
      }
    });

    sessions.set(id, session);
    renderSessionsWidget();
    return session;
  }

  function getSessionOrThrow(sessionId: string): BrowserSession {
    const session = sessions.get(sessionId);
    if (!session || session.page.isClosed()) {
      sessions.delete(sessionId);
      throw new Error(`Unknown sessionId: ${sessionId}`);
    }
    return session;
  }

  function attachAbort(signal: AbortSignal | undefined, sessionId: string) {
    if (!signal) return () => {};
    const onAbort = () => {
      void closeSession(sessionId);
    };
    if (signal.aborted) {
      onAbort();
      return () => {};
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
  }

  async function withSessionMutex<T>(session: BrowserSession, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Error("Browser operation cancelled");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const previous = session.queue;
    session.queue = previous.then(() => gate, () => gate);
    await previous;

    if (signal?.aborted) {
      release();
      throw new Error("Browser operation cancelled");
    }

    session.activeOps += 1;
    try {
      return await fn();
    } finally {
      session.activeOps = Math.max(0, session.activeOps - 1);
      touchSession(session);
      release();
      scheduleBrowserCloseIfIdle();
    }
  }

  function buildPublicSnapshotResult(session: BrowserSession, snapshot: SnapshotState): PublicSnapshotResult {
    const result: PublicSnapshotResult = {
      sessionId: session.id,
      sessionName: session.name,
      snapshotId: snapshot.snapshotId,
      url: snapshot.finalUrl,
      title: snapshot.title,
      status: snapshot.status,
      metaDescription: snapshot.metaDescription,
      sessionTimeoutMs: session.timeoutMs,
      text: snapshot.textTruncation?.content ?? snapshot.renderedText,
      actionableElements: snapshot.actionableElements.map(toPublicActionableElement),
    };

    if (snapshot.textTruncation?.truncated) {
      result.textTruncated = true;
      result.textFullPath = snapshot.textFullPath;
      result.textStats = buildTextStats(snapshot.textTruncation);
    }

    if (snapshot.actionableElementsTruncated) {
      result.actionableElementsTruncated = true;
      result.totalActionableElements = snapshot.actionableElementsFullCount;
      result.returnedActionableElements = snapshot.actionableElementsReturnedCount;
    }

    return result;
  }

  function shrinkPublicResult(result: PublicSnapshotResult): PublicSnapshotResult {
    let jsonSize = jsonByteLength(result);
    if (jsonSize <= TARGET_JSON_BYTES) return result;

    let next = result;

    let maxElements = next.actionableElements.length;
    while (jsonSize > TARGET_JSON_BYTES && maxElements > MIN_PUBLIC_ACTIONABLE_ELEMENTS) {
      maxElements = Math.max(MIN_PUBLIC_ACTIONABLE_ELEMENTS, Math.floor(maxElements * 0.75));
      next = {
        ...next,
        actionableElements: next.actionableElements.slice(0, maxElements),
        actionableElementsTruncated: true,
        returnedActionableElements: Math.min(next.returnedActionableElements ?? maxElements, maxElements),
        totalActionableElements: next.totalActionableElements ?? result.actionableElements.length,
      };
      jsonSize = jsonByteLength(next);
    }

    if (jsonSize <= TARGET_JSON_BYTES) return next;

    let textBytes = Buffer.byteLength(next.text, "utf8");
    while (jsonSize > TARGET_JSON_BYTES && textBytes > MIN_PUBLIC_TEXT_BYTES) {
      textBytes = Math.max(MIN_PUBLIC_TEXT_BYTES, Math.floor(textBytes * 0.75));
      next = { ...next, text: truncateHead(next.text, { maxBytes: textBytes, maxLines: DEFAULT_MAX_LINES }).content, textTruncated: true };
      jsonSize = jsonByteLength(next);
    }

    return next;
  }

  function rememberSnapshot(
    session: BrowserSession,
    snapshot: SnapshotState,
    entry: Omit<StoredSnapshotEntry, "snapshot" | "createdAt">,
  ): StoredSnapshotEntry {
    session.snapshot = snapshot;
    const storedEntry: StoredSnapshotEntry = { ...entry, snapshot, createdAt: Date.now() };
    session.snapshotHistory = session.snapshotHistory.filter((item) => item.snapshot.snapshotId !== snapshot.snapshotId);
    session.snapshotHistory.push(storedEntry);
    while (session.snapshotHistory.length > MAX_SESSION_SNAPSHOT_HISTORY) {
      session.snapshotHistory.shift();
    }
    return storedEntry;
  }

  function getStoredSnapshot(session: BrowserSession, snapshotId: string): StoredSnapshotEntry | undefined {
    return session.snapshotHistory.find((entry) => entry.snapshot.snapshotId === snapshotId);
  }

  function buildChangedFields(previous: SnapshotState | undefined, snapshot: SnapshotState) {
    const changed: { url?: string; title?: string; status?: number } = {};
    if (!previous || previous.finalUrl !== snapshot.finalUrl) changed.url = snapshot.finalUrl;
    if (!previous || previous.title !== snapshot.title) changed.title = snapshot.title;
    if (!previous || previous.status !== snapshot.status) changed.status = snapshot.status;
    return changed;
  }

  function buildDeltaSnapshot(previous: SnapshotState | undefined, session: BrowserSession, snapshot: SnapshotState) {
    const delta: Record<string, unknown> = { ...buildChangedFields(previous, snapshot) };
    if (!previous || idsMayBeStale(previous, snapshot)) {
      delta.actionableElements = shrinkPublicResult(buildPublicSnapshotResult(session, snapshot)).actionableElements;
      if (snapshot.actionableElementsTruncated) {
        delta.actionableElementsTruncated = true;
        delta.totalActionableElements = snapshot.actionableElementsFullCount;
        delta.returnedActionableElements = snapshot.actionableElementsReturnedCount;
      }
    }
    if (!previous || previous.finalUrl !== snapshot.finalUrl) {
      delta.text = snapshot.textTruncation?.content ?? snapshot.renderedText;
      if (snapshot.textTruncation?.truncated) {
        delta.textTruncated = true;
        delta.textFullPath = snapshot.textFullPath;
        delta.textStats = buildTextStats(snapshot.textTruncation);
      }
    }
    return delta;
  }

  function buildJsonToolResult(payload: Record<string, unknown>) {
    const contentText = truncateHead(JSON.stringify(payload), { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES }).content;
    const contextStats: BrowserToolContextStats = {
      contentBytes: Buffer.byteLength(contentText, "utf8"),
      contentLines: countLines(contentText),
    };
    return { content: [{ type: "text" as const, text: contentText }], details: { ...payload, contextStats } };
  }

  function buildSnapshotToolResult(session: BrowserSession, snapshot: SnapshotState, extras?: Record<string, unknown>) {
    const base = shrinkPublicResult(buildPublicSnapshotResult(session, snapshot));
    const payload: Record<string, unknown> = { ...base, ...extras };
    return buildJsonToolResult(payload);
  }

  function buildBrowserActionPayload(
    session: BrowserSession,
    entry: StoredSnapshotEntry,
    mode: "execute" | "inspect",
    responseMode: ResponseMode,
    previousSnapshot?: SnapshotState,
  ) {
    const snapshot = entry.snapshot;
    const base: Record<string, unknown> = {
      sessionId: session.id,
      snapshotId: snapshot.snapshotId,
      mode,
      responseMode,
    };

    if (entry.results?.length) base.results = entry.results;
    if (entry.stop) base.stop = entry.stop;
    if (entry.next) base.next = entry.next;
    if (entry.screenshotPath) base.screenshotPath = entry.screenshotPath;

    if (responseMode === "full") {
      return {
        ...base,
        ...shrinkPublicResult(buildPublicSnapshotResult(session, snapshot)),
      };
    }

    if (responseMode === "delta") {
      return {
        ...base,
        ...buildDeltaSnapshot(previousSnapshot, session, snapshot),
      };
    }

    return {
      ...base,
      ...buildChangedFields(previousSnapshot, snapshot),
    };
  }

  function formatSessionLine(session: BrowserSession) {
    const snapshotId = session.snapshot?.snapshotId ?? "-";
    const url = session.snapshot?.finalUrl ?? (session.page.url() || "about:blank");
    const name = session.name ? ` ${session.name}` : "";
    return `${session.id}${name} ttl=${session.timeoutMs} snap=${snapshotId} ${url}`;
  }

  function sortedSessions() {
    return [...sessions.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  function rememberUiContext(ctx?: ExtensionContext | null) {
    if (ctx?.hasUI) lastUiContext = ctx;
  }

  function persistDebugState() {
    pi.appendEntry<BrowseDebugState>(DEBUG_STATE_ENTRY, { enabled: debugPanelsEnabled });
  }

  function persistSessionsPanelState() {
    pi.appendEntry<BrowseSessionsPanelState>(SESSIONS_PANEL_STATE_ENTRY, {
      expanded: sessionsPanelExpanded,
      visible: sessionsPanelVisible,
    });
  }

  function renderSessionsWidget(ctx?: ExtensionContext | null) {
    rememberUiContext(ctx);
    const target = ctx?.hasUI ? ctx : lastUiContext;
    if (!target?.hasUI) return;

    const activeSessions = sortedSessions();
    if (!sessionsPanelVisible || activeSessions.length === 0) {
      target.ui.setWidget(SESSIONS_WIDGET_ID, undefined);
      return;
    }

    target.ui.setWidget(SESSIONS_WIDGET_ID, (_tui, theme) => ({
      render(width: number): string[] {
        const visibleSessions = sessionsPanelExpanded ? activeSessions : activeSessions.slice(0, COLLAPSED_SESSIONS_LIMIT);
        const headerParts = [
          theme.fg("accent", theme.bold("Browser sessions")),
          theme.fg("muted", ` (${activeSessions.length} total`),
        ];

        if (!sessionsPanelExpanded && activeSessions.length > visibleSessions.length) {
          headerParts.push(theme.fg("muted", `, showing ${visibleSessions.length}`));
        }
        headerParts.push(theme.fg("muted", ")"));

        const detailHint = sessionsPanelExpanded ? "ctrl+alt+b collapse" : "ctrl+alt+b expand";
        const lines = [
          headerParts.join(""),
          ...visibleSessions.map((session) => formatSessionLine(session)),
        ];

        if (!sessionsPanelExpanded && activeSessions.length > visibleSessions.length) {
          lines.push(theme.fg("dim", `… ${activeSessions.length - visibleSessions.length} more sessions hidden • ${detailHint}`));
        } else {
          lines.push(theme.fg("dim", detailHint));
        }

        return lines.flatMap((line) => wrapTextWithAnsi(line, width));
      },
      invalidate() {},
    }));
  }

  function readPersistedUiState(ctx: ExtensionContext) {
    let restoredDebugEnabled: boolean | undefined;
    let restoredExpanded: boolean | undefined;
    let restoredVisible: boolean | undefined;

    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;

      if (entry.customType === DEBUG_STATE_ENTRY) {
        const data = entry.data as BrowseDebugState | undefined;
        if (typeof data?.enabled === "boolean") restoredDebugEnabled = data.enabled;
      }

      if (entry.customType === SESSIONS_PANEL_STATE_ENTRY) {
        const data = entry.data as BrowseSessionsPanelState | undefined;
        if (typeof data?.expanded === "boolean") restoredExpanded = data.expanded;
        if (typeof data?.visible === "boolean") restoredVisible = data.visible;
      }
    }

    return {
      debugEnabled: restoredDebugEnabled ?? false,
      sessionsExpanded: restoredExpanded ?? false,
      sessionsVisible: restoredVisible ?? false,
    };
  }

  function toggleSessionsPanelDetails(ctx: ExtensionContext) {
    if (!sessionsPanelVisible) {
      ctx.ui.notify("Browser sessions panel is hidden. Use /browser-sessions-toggle first.", "info");
      return;
    }
    sessionsPanelExpanded = !sessionsPanelExpanded;
    persistSessionsPanelState();
    renderSessionsWidget(ctx);
    ctx.ui.notify(`Browser sessions panel ${sessionsPanelExpanded ? "expanded" : "collapsed"}.`, "info");
  }

  function toggleSessionsPanelVisibility(ctx: ExtensionContext) {
    sessionsPanelVisible = !sessionsPanelVisible;
    persistSessionsPanelState();
    renderSessionsWidget(ctx);
    ctx.ui.notify(`Browser sessions panel ${sessionsPanelVisible ? "shown" : "hidden"}.`, "info");
  }

  function syncDebugStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (debugPanelsEnabled) {
      ctx.ui.setStatus("browse-debug", ctx.ui.theme.fg("warning", "browse-debug:on"));
    } else {
      ctx.ui.setStatus("browse-debug", undefined);
    }
  }

  function restoreUiState(ctx: ExtensionContext) {
    rememberUiContext(ctx);
    const restoredState = readPersistedUiState(ctx);
    debugPanelsEnabled = restoredState.debugEnabled;
    sessionsPanelExpanded = restoredState.sessionsExpanded;
    sessionsPanelVisible = restoredState.sessionsVisible;
    syncDebugStatus(ctx);
    renderSessionsWidget(ctx);
  }

  pi.on("session_shutdown", async () => {
    clearInterval(cleanupTimer);
    await closeBrowser();
  });

  pi.on("session_start", async (_event, ctx) => {
    restoreUiState(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    restoreUiState(ctx);
  });

  pi.registerCommand("browse-debug-toggle", {
    description: "Toggle browse/browser_action debug panels",
    handler: async (_args, ctx) => {
      debugPanelsEnabled = !debugPanelsEnabled;
      persistDebugState();
      syncDebugStatus(ctx);
      ctx.ui.notify(
        debugPanelsEnabled
          ? "Browse debug enabled: browse responses and browser_action requests are expanded."
          : "Browse debug disabled.",
        "info",
      );
    },
  });

  pi.registerShortcut(Key.ctrlAlt("b"), {
    description: "Toggle browser sessions panel detail",
    handler: async (ctx) => {
      toggleSessionsPanelDetails(ctx);
    },
  });

  pi.registerCommand("browser-sessions-toggle", {
    description: "Toggle browser sessions panel visibility",
    handler: async (_args, ctx) => {
      await cleanupExpiredSessions();
      toggleSessionsPanelVisibility(ctx);
    },
  });

  pi.registerCommand("browser-close-all", {
    description: "Close all live browser sessions",
    handler: async (_args, ctx) => {
      const closed = await closeAllSessions();
      renderSessionsWidget(ctx);
      ctx.ui.notify(closed > 0 ? `Closed ${closed} browser session${closed === 1 ? "" : "s"}.` : "No live browser sessions.", "info");
    },
  });

  pi.registerTool({
    name: "browse",
    label: "Browse",
    description: `Browse a web page with headless Chrome via Puppeteer and return rendered text plus actionable elements. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}. Sessions are isolated by tab and expire after their idle timeout.`,
    promptSnippet: "Browse an HTTP/HTTPS URL in headless Chrome and return JSON with rendered text and actionable elements.",
    promptGuidelines: [
      "Use browse for web pages instead of bash/curl when you need rendered text after JavaScript execution.",
      "Each browse call can create or reuse an isolated browser session identified by sessionId.",
      "Reuse sessionId to continue working in the same tab. Use a new sessionId for parallel browsing tasks.",
    ],
    parameters: BrowseParams,

    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const session = await getOrCreateSession(params.sessionId, params.sessionName, params.sessionTimeoutMs);
      return withSessionMutex(session, signal, async () => {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(params.url);
        } catch {
          throw new Error(`Invalid URL: ${params.url}`);
        }
        if (!["http:", "https:"].includes(parsedUrl.protocol)) {
          throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
        }

        const detachAbort = attachAbort(signal, session.id);
        const page = session.page;
        const navigationTimeoutMs = getTimeoutMs("navigation");
        const postLoadWaitMs = getTimeoutMs("postLoadWait");

        try {
          throwIfAborted(signal, "Browse cancelled");
          page.setDefaultNavigationTimeout(navigationTimeoutMs);
          page.setDefaultTimeout(navigationTimeoutMs);

          const response = await page.goto(parsedUrl.toString(), { waitUntil: "networkidle2", timeout: navigationTimeoutMs });
          throwIfAborted(signal, "Browse cancelled");
          await waitForPageQuiet(page, Math.min(navigationTimeoutMs, POST_NAVIGATION_SETTLE_TIMEOUT_MS), postLoadWaitMs);
          throwIfAborted(signal, "Browse cancelled");

          const snapshot = await extractSnapshot(page, response, session.id, nextSnapshotId(), session.secretValues);
          rememberSnapshot(session, snapshot, { source: "browse" });
          return buildSnapshotToolResult(session, snapshot);
        } finally {
          detachAbort();
        }
      });
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("browse ")) + theme.fg("accent", args.url);
      if (args.sessionId) text += theme.fg("muted", ` sid=${args.sessionId}`);
      if (args.sessionTimeoutMs !== undefined) text += theme.fg("dim", ` ttl=${args.sessionTimeoutMs}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, _options, theme) {
      const d = result.details as BrowserToolResultDetails | undefined;
      if (!d) return new Text("", 0, 0);
      return makeDebugPanel(
        theme,
        () => {
          let text = theme.fg("success", `${d.sessionId} `) + theme.fg("accent", d.title || (typeof d.url === "string" ? d.url : ""));
          text += theme.fg("muted", formatContextStats(d.contextStats));
          if (d.textTruncated) text += theme.fg("warning", " truncated");
          return text;
        },
        "browse response",
        () => result.content?.map((item) => (item.type === "text" ? item.text : "")).join("\n") || d,
        () => debugPanelsEnabled,
      );
    },
  });

  pi.registerTool({
    name: "browser_action",
    label: "Browser Action",
    description: "Execute actions against the latest live browser snapshot or inspect a stored snapshot result. Supports click, fill, secure_fill, select, check, uncheck, submit, and screenshot. Use responseMode to control detail level.",
    promptSnippet: "Perform actions on a browser session using sessionId, snapshotId, and elementId values returned by browse, or inspect a stored snapshot by inspectSnapshotId.",
    promptGuidelines: [
      "Use browser_action only after browse has returned a current snapshot for that session.",
      "Execute actions with the latest live snapshotId; inspect older stored results with inspectSnapshotId.",
      "Prefer responseMode:'minimal' for action execution and request richer detail later only when needed.",
      "Use secure_fill only for password inputs when the value should be resolved locally from macOS Keychain after user confirmation.",
      "Use screenshot in its own browser_action call. It captures a full-page PNG and returns a local file path.",
      "If browser_action returns stop:'changed', continue with one action per call using the latest snapshotId.",
    ],
    parameters: BrowserActionParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const session = getSessionOrThrow(params.sessionId);
      const responseMode = normalizeResponseMode(params.responseMode);
      const hasActions = Array.isArray(params.actions) && params.actions.length > 0;
      const inspectSnapshotId = params.inspectSnapshotId?.trim();

      if (hasActions === Boolean(inspectSnapshotId)) {
        throw new Error("Provide exactly one mode: actions for execute mode, or inspectSnapshotId for inspect mode");
      }

      if (hasActions && params.actions!.some((action) => action.type === "screenshot") && params.actions!.length !== 1) {
        throw new Error("screenshot must be executed in a separate browser_action call");
      }

      return withSessionMutex(session, signal, async () => {
        touchSession(session, params.sessionTimeoutMs);

        if (inspectSnapshotId) {
          const entry = getStoredSnapshot(session, inspectSnapshotId);
          if (!entry) throw new Error(`Unknown inspectSnapshotId: ${inspectSnapshotId}`);
          const previousSnapshot = entry.previousSnapshotId ? getStoredSnapshot(session, entry.previousSnapshotId)?.snapshot : undefined;
          return buildJsonToolResult(buildBrowserActionPayload(session, entry, "inspect", responseMode, previousSnapshot));
        }

        if (!session.snapshot) throw new Error(`No snapshot for sessionId: ${params.sessionId}`);
        if (!params.snapshotId) throw new Error("snapshotId is required when executing browser actions");
        if (params.snapshotId !== session.snapshot.snapshotId) {
          throw new Error(`Stale snapshotId: expected ${session.snapshot.snapshotId}, got ${params.snapshotId}`);
        }

        const detachAbort = attachAbort(signal, session.id);
        const page = session.page;
        const navigationTimeoutMs = getTimeoutMs("navigation");
        const postLoadWaitMs = getTimeoutMs("postLoadWait");
        const startingSnapshot = session.snapshot;

        try {
          throwIfAborted(signal, "browser_action cancelled");

          const results: BrowserActionResult[] = [];
          let stop: "changed" | undefined;
          let screenshotPath: string | undefined;

          for (let index = 0; index < params.actions!.length; index += 1) {
            throwIfAborted(signal, "browser_action cancelled");

            const requestedAction = params.actions![index] as PendingBrowserAction;
            const action: PendingBrowserAction = {
              ...requestedAction,
              elementId: requestedAction.elementId?.trim() || undefined,
            };
            const beforeSnapshot = session.snapshot!;
            const actionableElementsById = indexActionableElements(beforeSnapshot);
            const metadata = action.elementId ? actionableElementsById.get(action.elementId) : undefined;

            if (actionRequiresElementId(action.type) && !action.elementId) {
              results.push(makeActionResult(index, action, "error", `Action ${action.type} requires an elementId`));
              break;
            }

            if (actionRequiresValue(action.type) && typeof action.value !== "string") {
              results.push(makeActionResult(index, action, "error", `Action ${action.type} requires a value`));
              break;
            }

            if (actionRequiresSecretName(action.type) && (!action.secretName || !action.secretName.trim())) {
              results.push(makeActionResult(index, action, "error", "Action secure_fill requires a secretName"));
              break;
            }

            if (action.type === "secure_fill" && typeof action.value === "string") {
              results.push(makeActionResult(index, action, "error", "Action secure_fill uses secretName instead of value"));
              break;
            }

            if (action.type === "screenshot") {
              try {
                const screenshotSnapshotId = nextSnapshotId();
                screenshotPath = await captureFullPageScreenshot(page, session.id, screenshotSnapshotId);
                results.push(makeActionResult(index, action, "ok", `Saved screenshot to ${screenshotPath}`));

                throwIfAborted(signal, "browser_action cancelled");
                session.snapshot = await extractSnapshot(page, null, session.id, screenshotSnapshotId, session.secretValues);
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                results.push(makeActionResult(index, action, "error", message));
                break;
              }
              continue;
            }

            const handle = await getElementHandle(page, action.elementId!);
            if (!handle) {
              results.push(makeActionResult(index, action, "error", "Element not found in current snapshot"));
              break;
            }

            try {
              if (action.type === "secure_fill") {
                if (!ctx.hasUI) {
                  results.push(makeActionResult(index, action, "error", "secure_fill requires interactive UI for confirmation"));
                  break;
                }

                const resolution = await resolveSecureFillValue(ctx, action.secretName!, signal);
                if (!resolution) {
                  results.push(makeActionResult(index, action, "error", "secure_fill cancelled before a value was resolved"));
                  break;
                }

                throwIfAborted(signal, "browser_action cancelled");
                const confirmed = await confirmSecureFill(ctx, action, metadata, beforeSnapshot.finalUrl, resolution, signal);
                if (!confirmed) {
                  results.push(makeActionResult(index, action, "error", "secure_fill cancelled by user"));
                  break;
                }

                const resolvedValue = normalizeMaskedSecretValue(resolution.value);
                addSessionSecretValue(session, resolution.value);
                action.value = resolvedValue;
              }

              const response = await executeBrowserAction(
                page,
                action,
                handle,
                metadata,
                navigationTimeoutMs,
                postLoadWaitMs,
              );
              results.push(makeActionResult(index, action, "ok"));

              throwIfAborted(signal, "browser_action cancelled");
              session.snapshot = await extractSnapshot(page, response, session.id, nextSnapshotId(), session.secretValues);

              if (index < params.actions!.length - 1 && idsMayBeStale(beforeSnapshot, session.snapshot)) {
                stop = "changed";
                break;
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              results.push(makeActionResult(index, action, "error", message));
              break;
            } finally {
              await handle.dispose().catch(() => undefined);
            }
          }

          if (!session.snapshot) throw new Error("No session snapshot after action execution");
          const entry = rememberSnapshot(session, session.snapshot, {
            source: "action",
            previousSnapshotId:
              startingSnapshot?.snapshotId && startingSnapshot.snapshotId !== session.snapshot.snapshotId
                ? startingSnapshot.snapshotId
                : undefined,
            results,
            stop,
            next: stop ? "per_action" : undefined,
            screenshotPath,
          });
          return buildJsonToolResult(buildBrowserActionPayload(session, entry, "execute", responseMode, startingSnapshot));
        } finally {
          detachAbort();
        }
      });
    },

    renderCall(args, theme) {
      return makeDebugPanel(
        theme,
        () => {
          let text = theme.fg("toolTitle", theme.bold("browser_action ")) + theme.fg("accent", `sid=${args.sessionId}`);
          if (args.inspectSnapshotId) {
            text += theme.fg("muted", ` inspect=${args.inspectSnapshotId}`);
          } else if (args.snapshotId) {
            text += theme.fg("muted", ` ${args.snapshotId}`);
          }
          if (args.responseMode) text += theme.fg("dim", ` mode=${args.responseMode}`);
          if (args.sessionTimeoutMs !== undefined) text += theme.fg("dim", ` ttl=${args.sessionTimeoutMs}`);
          if (Array.isArray(args.actions)) text += theme.fg("dim", ` actions=${args.actions.length}`);
          return text;
        },
        "browser_action request",
        () => args,
        () => debugPanelsEnabled,
      );
    },

    renderResult(result, _options, theme) {
      const d = result.details as BrowserToolResultDetails | undefined;
      if (!d) return new Text("", 0, 0);
      const ok = Array.isArray(d.results) ? d.results.filter((r) => r.status === "ok").length : 0;
      const err = Array.isArray(d.results) ? d.results.filter((r) => r.status === "error").length : 0;
      let text = theme.fg("success", `${d.sessionId} ${d.snapshotId}`);
      if (d.mode === "inspect") text += theme.fg("accent", " inspect");
      if (typeof d.responseMode === "string") text += theme.fg("muted", ` ${d.responseMode}`);
      text += theme.fg("muted", ` ok=${ok}${formatContextStats(d.contextStats)}`);
      if (err > 0) text += theme.fg("error", ` err=${err}`);
      if (d.stop) text += theme.fg("warning", ` stop=${d.stop}`);
      if (typeof d.screenshotPath === "string") text += theme.fg("accent", ` shot=${d.screenshotPath}`);
      return new Text(text, 0, 0);
    },
  });
}
