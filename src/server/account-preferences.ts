import { BookingFailure, rows } from "./booking.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";

export type AccountLocale = "en" | "fr" | "ar";
export type AccountTheme = "system" | "light" | "dark";
export type AccountNotifications = {
  appointmentReminders: boolean;
  securityAlerts: boolean;
  marketingEmail: boolean;
};
export type AccountPreferences = {
  locale: AccountLocale;
  theme: AccountTheme;
  notifications: AccountNotifications;
  version: number;
  updatedAt: string | null;
};
export type AccountPreferencesUpdate = Omit<AccountPreferences, "version" | "updatedAt"> & {
  expectedVersion: number;
};

const defaults: AccountPreferences = {
  locale: "en",
  theme: "system",
  notifications: {
    appointmentReminders: true,
    securityAlerts: true,
    marketingEmail: false,
  },
  version: 0,
  updatedAt: null,
};

function validUserId(userId: string) {
  return typeof userId === "string" && userId.length > 0 && userId.length <= 200;
}

export async function readAccountPreferences(pool: TransactionPool, userId: string) {
  if (!validUserId(userId)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    "account-preferences",
    async (connection) => {
      const [row] = await rows<{
        locale: AccountLocale;
        theme: AccountTheme;
        notifications: AccountNotifications;
        version: number;
        updated_at: Date;
      }>(
        connection,
        "SELECT locale,theme,notifications,version,updated_at FROM account_preferences WHERE user_id=$1",
        [userId],
      );
      return row
        ? {
            locale: row.locale,
            theme: row.theme,
            notifications: row.notifications,
            version: row.version,
            updatedAt: row.updated_at.toISOString(),
          }
        : { ...defaults, notifications: { ...defaults.notifications } };
    },
    userId,
  );
}

export async function saveAccountPreferences(
  pool: TransactionPool,
  userId: string,
  input: AccountPreferencesUpdate,
) {
  if (
    !validUserId(userId) ||
    !input ||
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 0 ||
    input.expectedVersion > 2_000_000_000 ||
    !["en", "fr", "ar"].includes(input.locale) ||
    !["system", "light", "dark"].includes(input.theme) ||
    !input.notifications ||
    typeof input.notifications.appointmentReminders !== "boolean" ||
    typeof input.notifications.securityAlerts !== "boolean" ||
    typeof input.notifications.marketingEmail !== "boolean"
  )
    throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    "account-preferences",
    async (connection) => {
      const [row] = await rows<{
        locale: AccountLocale;
        theme: AccountTheme;
        notifications: AccountNotifications;
        version: number;
        updated_at: Date;
      }>(
        connection,
        "INSERT INTO account_preferences(user_id,locale,theme,notifications,version,updated_at) " +
          "VALUES($1,$2,$3,$4::jsonb,1,clock_timestamp()) " +
          "ON CONFLICT(user_id) DO UPDATE SET locale=excluded.locale,theme=excluded.theme, " +
          "notifications=excluded.notifications,version=account_preferences.version+1,updated_at=clock_timestamp() " +
          "WHERE account_preferences.version=$5 RETURNING locale,theme,notifications,version,updated_at",
        [
          userId,
          input.locale,
          input.theme,
          JSON.stringify(input.notifications),
          input.expectedVersion,
        ],
      );
      if (!row) throw new BookingFailure("CONFLICT");
      return {
        locale: row.locale,
        theme: row.theme,
        notifications: row.notifications,
        version: row.version,
        updatedAt: row.updated_at.toISOString(),
      };
    },
    userId,
  );
}
