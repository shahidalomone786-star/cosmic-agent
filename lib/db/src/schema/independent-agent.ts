import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const independentAgentSessionsTable = pgTable(
  "independent_agent_sessions",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    status: text("status").notNull(),
    state: jsonb("state").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    ownerProjectUpdatedIdx: index("independent_agent_sessions_owner_project_updated_idx").on(
      table.ownerId,
      table.projectId,
      table.updatedAt,
    ),
  }),
);
