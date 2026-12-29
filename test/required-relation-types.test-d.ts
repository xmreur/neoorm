import { defineSchema, fk, id, table, text } from "../src/schema/index.js";
import type { InferFindResult } from "../src/schema/relation-types.js";

const schema = defineSchema({
	users: table({
		id: id(),
		email: text().notNull(),
	}),
	sessions: table({
		id: id(),
		userId: fk("users").notNull(),
		impersonatorId: fk("users"),
	}),
	profiles: table({
		userId: fk("users").primary().unique(),
		bio: text(),
	}),
});

type Tables = typeof schema._tables;

type UserRow = { id: string; email: string };

// Owned .notNull() FK with `true` -> non-null
type SessionWithUser = InferFindResult<Tables, "sessions", { user: true }>;
declare const sessionWithUser: SessionWithUser;
const _userNonNull: UserRow = sessionWithUser.user;

// Owned .notNull() FK with `{ select }` -> non-null
type SessionWithUserSelect = InferFindResult<
	Tables,
	"sessions",
	{ user: { select: { email: true } } }
>;
declare const sessionWithUserSelect: SessionWithUserSelect;
const _userEmailNonNull: { email: string } = sessionWithUserSelect.user;

// Owned .notNull() FK with `{ where: undefined }` -> non-null
type SessionWithUndefinedWhere = InferFindResult<
	Tables,
	"sessions",
	{ user: { where: undefined } }
>;
declare const sessionWithUndefinedWhere: SessionWithUndefinedWhere;
const _userUndefinedWhereNonNull: UserRow = sessionWithUndefinedWhere.user;

// Owned .notNull() FK with `{ where: ... }` -> nullable
type SessionWithFilteredUser = InferFindResult<
	Tables,
	"sessions",
	{ user: { where: { email: "a@b.c" } } }
>;
declare const sessionWithFilteredUser: SessionWithFilteredUser;
const _userFilteredNullable: UserRow | null = sessionWithFilteredUser.user;
// @ts-expect-error - filtered include can return null
const _userFilteredNotNonNull: UserRow = sessionWithFilteredUser.user;

// Owned .notNull() FK with `{ where: { email?: string } | undefined }` -> nullable
type SessionWithMaybeFilteredUser = InferFindResult<
	Tables,
	"sessions",
	{ user: { where: { email?: string } | undefined } }
>;
declare const sessionWithMaybeFilteredUser: SessionWithMaybeFilteredUser;
const _userMaybeFilteredNullable: UserRow | null =
	sessionWithMaybeFilteredUser.user;
// @ts-expect-error - optional where can filter out the relation
const _userMaybeFilteredNotNonNull: UserRow = sessionWithMaybeFilteredUser.user;

// Nullable owned FK -> nullable
type SessionWithImpersonator = InferFindResult<
	Tables,
	"sessions",
	{ impersonator: true }
>;
declare const sessionWithImpersonator: SessionWithImpersonator;
const _impersonatorNullable: UserRow | null =
	sessionWithImpersonator.impersonator;
// @ts-expect-error - nullable FK can be null
const _impersonatorNotNonNull: UserRow = sessionWithImpersonator.impersonator;

// Owned .primary().unique() FK on child -> non-null
type ProfileWithUser = InferFindResult<Tables, "profiles", { user: true }>;
declare const profileWithUser: ProfileWithUser;
const _profileUserNonNull: UserRow = profileWithUser.user;

void _userNonNull;
void _userEmailNonNull;
void _userUndefinedWhereNonNull;
void _userFilteredNullable;
void _userFilteredNotNonNull;
void _userMaybeFilteredNullable;
void _userMaybeFilteredNotNonNull;
void _impersonatorNullable;
void _impersonatorNotNonNull;
void _profileUserNonNull;
