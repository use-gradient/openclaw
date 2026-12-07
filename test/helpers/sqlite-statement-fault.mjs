/**
 * Patch node:sqlite so an enabled rule installs its TEMP trigger around each matching
 * statement. Returns a function that restores the original prototypes.
 */
export function installSqliteStatementFaults(
  { DatabaseSync, StatementSync },
  enabled,
  rules,
  exit,
) {
  const statements = new WeakMap();
  const prepare = DatabaseSync.prototype.prepare;
  const originals = Object.fromEntries(
    ["run", "get", "all", "iterate"].map((method) => [method, StatementSync.prototype[method]]),
  );
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    statements.set(statement, {
      database: this,
      sql: sql.trimStart().toLowerCase().replaceAll('"', ""),
    });
    return statement;
  };
  const faults = rules.map((rule) => ({ ...rule, match: new RegExp(rule.pattern, rule.flags) }));
  function install(statement) {
    const prepared = statements.get(statement);
    if (!prepared) {
      return () => {};
    }
    const selected = faults.filter((fault, index) => {
      if (!Atomics.load(enabled, index) || !fault.match.test(prepared.sql)) {
        return false;
      }
      if ("exitOnMatch" in fault) {
        if (exit && Atomics.sub(enabled, index, 1) === 1) {
          exit();
        }
        return false;
      }
      return true;
    });
    // TEMP triggers affect the actual write without invalidating the admitted main schema.
    for (const fault of selected) {
      prepared.database.exec(fault.sql);
    }
    return () => {
      for (const fault of selected.toReversed()) {
        prepared.database.exec(`DROP TRIGGER temp.${fault.name}`);
      }
    };
  }
  for (const method of ["run", "get", "all"]) {
    const original = originals[method];
    StatementSync.prototype[method] = function (...args) {
      const restore = install(this);
      try {
        return Reflect.apply(original, this, args);
      } finally {
        restore();
      }
    };
  }
  const iterate = originals.iterate;
  StatementSync.prototype.iterate = function* (...args) {
    const restore = install(this);
    try {
      const iterator = Reflect.apply(iterate, this, args);
      try {
        yield* iterator;
      } finally {
        // yield* does not close its delegate when next() throws; reset the native statement.
        iterator.return?.();
      }
    } finally {
      restore();
    }
  };
  return () => {
    DatabaseSync.prototype.prepare = prepare;
    Object.assign(StatementSync.prototype, originals);
  };
}
