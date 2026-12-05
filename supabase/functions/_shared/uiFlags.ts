// Display switches that Operations can change without a deploy: app_settings.ui_flags.
//
//   show_instructor_names   true (default) / false. Names are removed from every customer-facing slot / plan / booking response on
//                           the server, so turning it off hides them everywhere at once (also in browsers that cached older data).
//
// Switch them with SQL, see DB_change.md.

export interface UiFlags {
  showInstructorNames: boolean;
}

export const DEFAULT_UI_FLAGS: UiFlags = { showInstructorNames: true };

/** Only an explicit `false` turns instructor names off; a missing row or key keeps the default (shown, for the testing phase). */
export function readUiFlags(raw: unknown): UiFlags {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { showInstructorNames: v.show_instructor_names === false ? false : DEFAULT_UI_FLAGS.showInstructorNames };
}

// deno-lint-ignore no-explicit-any
type Db = any;

/**
 * Read the flags. Never throws. If the settings table cannot be read the names are HIDDEN (fail closed): a database hiccup must
 * never be the reason an instructor's name reaches a customer after it was switched off.
 */
export async function loadUiFlags(client: Db): Promise<UiFlags> {
  try {
    const { data, error } = await client.from("app_settings").select("value").eq("key", "ui_flags").maybeSingle();
    if (error) return { showInstructorNames: false };
    return readUiFlags(data?.value);
  } catch (_e) {
    return { showInstructorNames: false };
  }
}

/** The one place that decides whether a name is sent. */
export const nameIfShown = (flags: UiFlags, name: string | null | undefined): string | null => (flags.showInstructorNames ? (name ?? null) : null);

/**
 * The scheduler's notice for the customer. The notices that talk about the NEXT / SECOND MONTH are not shown any more (the
 * scheduling itself is unchanged; the customer is simply not told). The notice about classes outside their preferred times stays.
 */
export const MONTH_NOTICE_STAGES = ["ext-strict", "ext-breach", "within-2-months"] as const;
export function customerNotice(stage: string, notice: string | null): string | null {
  return (MONTH_NOTICE_STAGES as readonly string[]).includes(stage) ? null : notice;
}
