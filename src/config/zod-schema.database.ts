import { z } from "zod";
import { projectConfigFieldMetadata } from "./schema.field-metadata.js";
import { configUiMetadata } from "./zod-schema.sensitive.js";

const DatabaseFamilyEngineSchema = z.enum(["sqlite"]).register(configUiMetadata, {
  label: "Family Database Engine",
  help: "Database engine for this family. SQLite is the only supported engine.",
});

const DatabaseFamilySchema = z.strictObject({ engine: DatabaseFamilyEngineSchema }).optional();

export const DatabaseConfigSchema = z
  .strictObject({
    engine: z.enum(["sqlite"]).optional().register(configUiMetadata, {
      label: "Database Engine",
      help: "Store engine. SQLite is the only supported engine.",
    }),
    families: z
      .strictObject({
        state: DatabaseFamilySchema,
        agent: DatabaseFamilySchema,
        workboard: DatabaseFamilySchema,
        logbook: DatabaseFamilySchema,
        "team-reports": DatabaseFamilySchema,
      })
      .optional()
      .register(configUiMetadata, {
        label: "Family Database Engines",
        help: "Per-family engine settings for state, agent, workboard, logbook, and team-reports.",
      }),
  })
  .optional()
  .register(configUiMetadata, {
    label: "Database",
    help: "Database engine selection. SQLite is the only supported engine.",
  });

export const { labels: DATABASE_FIELD_LABELS, help: DATABASE_FIELD_HELP } =
  projectConfigFieldMetadata(DatabaseConfigSchema, "database");
