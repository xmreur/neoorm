import { QueryErrorCode } from "../runtime/error-codes.js";
import {
	NeoOrmError,
	NeoOrmQueryError,
	NeoOrmSchemaError,
} from "../runtime/errors.js";

export type StudioErrorBody = {
	error: {
		code: string;
		message: string;
		tableAccessor?: string;
		columnTsName?: string;
		columnSqlName?: string;
		constraint?: string;
		detail?: string;
	};
};

const CLIENT_ERROR_CODES = new Set<string>([
	QueryErrorCode.unique_violation,
	QueryErrorCode.not_null_violation,
	QueryErrorCode.foreign_key_violation,
	QueryErrorCode.check_violation,
	QueryErrorCode.invalid_input,
	QueryErrorCode.unknown_table,
	QueryErrorCode.unknown_column,
	QueryErrorCode.unknown_relation,
	QueryErrorCode.unique_where_invalid,
	QueryErrorCode.where_required,
	QueryErrorCode.invalid_args,
	QueryErrorCode.invalid_cursor,
	QueryErrorCode.invalid_nested_write,
	QueryErrorCode.missing_primary_key,
	QueryErrorCode.unsupported_operation,
	QueryErrorCode.relation_not_found,
	QueryErrorCode.column_not_found,
]);

const UNAVAILABLE_CODES = new Set<string>([
	QueryErrorCode.connection_error,
	QueryErrorCode.driver_error,
]);

function studioBody(
	code: string,
	message: string,
	extra: Omit<StudioErrorBody["error"], "code" | "message"> = {},
): StudioErrorBody {
	return { error: { code, message, ...extra } };
}

/** Map a thrown error to an HTTP status + JSON body for Studio API responses. */
export function toStudioError(err: unknown): {
	status: number;
	body: StudioErrorBody;
} {
	if (err instanceof NeoOrmError) {
		const body = studioBodyFor(err);
		if (UNAVAILABLE_CODES.has(err.code)) {
			return {
				status: 503,
				body: studioBody(err.code, "Database unavailable"),
			};
		}
		if (CLIENT_ERROR_CODES.has(err.code)) return { status: 400, body };
		return internalStudioError();
	}
	if (err instanceof SyntaxError) {
		return {
			status: 400,
			body: studioBody("invalid_json", "Invalid JSON"),
		};
	}
	return internalStudioError();
}

function studioBodyFor(err: NeoOrmError): StudioErrorBody {
	if (err instanceof NeoOrmQueryError) {
		return studioBody(err.code, err.message, {
			...(err.table !== undefined ? { tableAccessor: err.table } : {}),
			...(err.column !== undefined ? { columnTsName: err.column } : {}),
			...(err.columnSql !== undefined
				? { columnSqlName: err.columnSql }
				: {}),
			...(err.constraint !== undefined
				? { constraint: err.constraint }
				: {}),
			detail: err.detail,
		});
	}
	if (err instanceof NeoOrmSchemaError) {
		return studioBody(err.code, err.message, {
			...(err.table !== undefined ? { tableAccessor: err.table } : {}),
			...(err.detail !== "" ? { detail: err.detail } : {}),
		});
	}
	return studioBody(err.code, err.message);
}

function internalStudioError(): { status: number; body: StudioErrorBody } {
	return {
		status: 500,
		body: studioBody("internal", "Internal server error"),
	};
}
