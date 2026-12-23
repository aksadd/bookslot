import { AsyncLocalStorage } from "node:async_hooks";

const serializable = new AsyncLocalStorage<boolean>();
const protectedPools = new WeakSet<object>();
const wrappedPools = new WeakMap<object, object>();

/** Native PG pool decorator. Only supported account-lifecycle transactions opt into this isolation. */
export function accountMutationDatabase<T>(database: T): T {
  if (
    typeof database !== "object" ||
    database === null ||
    !("connect" in database) ||
    typeof database.connect !== "function"
  )
    return database;
  if (protectedPools.has(database)) return database;
  const found = wrappedPools.get(database);
  if (found) return found as T;
  const pool = database as T & { connect(): Promise<object> };
  const wrapped = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect")
        return async () => {
          const connection = await target.connect();
          let uncertainCommit = false;
          return new Proxy(connection, {
            get(client, key, clientReceiver) {
              const method = Reflect.get(client, key, clientReceiver);
              if (key === "query" && typeof method === "function")
                return (...args: unknown[]) => {
                  const query = args[0],
                    text =
                      typeof query === "string"
                        ? query
                        : query &&
                            typeof query === "object" &&
                            "text" in query &&
                            typeof query.text === "string"
                          ? query.text
                          : "";
                  if (serializable.getStore() && /^\s*(begin|start\s+transaction)\b/i.test(text))
                    args[0] =
                      typeof query === "string"
                        ? "BEGIN ISOLATION LEVEL SERIALIZABLE"
                        : { ...(query as object), text: "BEGIN ISOLATION LEVEL SERIALIZABLE" };
                  const response = Reflect.apply(method, client, args);
                  if (serializable.getStore() && /^\s*commit\b/i.test(text))
                    return Promise.resolve(response).catch((error) => {
                      uncertainCommit = true;
                      throw error;
                    });
                  return response;
                };
              if (key === "release" && typeof method === "function")
                return (error?: Error) =>
                  Reflect.apply(method, client, [
                    uncertainCommit
                      ? new Error("Account commit outcome unknown; discard connection")
                      : error,
                  ]);
              return typeof method === "function" ? method.bind(client) : method;
            },
          });
        };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  protectedPools.add(wrapped);
  wrappedPools.set(database, wrapped);
  return wrapped;
}
export const isAccountMutationDatabase = (database: unknown) =>
  typeof database === "object" && database !== null && protectedPools.has(database);
export const withAccountMutationIsolation = <T>(work: () => Promise<T>) =>
  serializable.run(true, work);
