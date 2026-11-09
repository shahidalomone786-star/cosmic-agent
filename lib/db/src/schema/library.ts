import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

export const userLibraryItemsTable = pgTable(
  "user_library_items",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    itemType: text("item_type").notNull(), // 'prompt' | 'skill'
    itemId: text("item_id").notNull(), // prompt ID or skill ID
    isFavorite: boolean("is_favorite").notNull().default(false),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userItemIdx: index("user_library_items_user_item_idx").on(
      table.userId,
      table.itemType,
      table.itemId,
    ),
  }),
);
