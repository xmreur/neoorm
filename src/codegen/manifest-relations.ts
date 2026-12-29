import type {
	Manifest,
	ManifestRelation,
	ManifestTable,
} from "../dialect/types.js";
import { primaryKeySqlName } from "../runtime/query/primary-key.js";
import { sanitizeTsIdentifier } from "../utils/case.js";
import { singularize } from "../utils/inflect.js";

export function pascalCase(str: string): string {
	return str
		.replace(/(^|_)([a-z])/g, (_, __, c: string) => c.toUpperCase())
		.replace(/_/g, "");
}

/** Generated model type name: PascalCase singular of the table accessor. */
export function modelTypeName(accessor: string): string {
	return sanitizeTsIdentifier(pascalCase(singularize(accessor)));
}

function uniqueRelations(table: ManifestTable): ManifestRelation[] {
	const seen = new Set<string>();
	const result: ManifestRelation[] = [];
	for (const rel of table.relations) {
		if (seen.has(rel.name)) continue;
		seen.add(rel.name);
		result.push(rel);
	}
	return result;
}

function m2mTargetColumn(manifest: Manifest, targetAccessor: string): string {
	const targetTable = manifest.tables[targetAccessor];
	if (!targetTable || targetTable.primaryKey.length === 0) return "";
	return primaryKeySqlName(targetTable);
}

/** Accessors of M2M through (junction) tables. */
export function throughAccessors(manifest: Manifest): Set<string> {
	return new Set(manifest.manyToMany.map((m) => m.throughAccessor));
}

/** User-facing relations: FK/inverse plus M2M aliases, excluding junction-table hops */
export function effectiveRelations(
	manifest: Manifest,
	table: ManifestTable,
): ManifestRelation[] {
	const through = throughAccessors(manifest);
	const seen = new Set<string>();
	const result: ManifestRelation[] = [];

	for (const rel of uniqueRelations(table)) {
		if (through.has(rel.targetAccessor)) continue;
		if (seen.has(rel.name)) continue;
		seen.add(rel.name);
		result.push(rel);
	}

	for (const m2m of manifest.manyToMany) {
		if (m2m.leftAccessor === table.accessor && !seen.has(m2m.as)) {
			seen.add(m2m.as);
			result.push({
				name: m2m.as,
				targetTable: m2m.rightTable,
				targetAccessor: m2m.rightAccessor,
				fkColumn: m2m.leftFkColumn,
				fkSqlColumn: m2m.leftFkColumn,
				targetColumn: m2mTargetColumn(manifest, m2m.rightAccessor),
				cardinality: "many",
				inverse: m2m.inverse,
			});
		}
		if (m2m.rightAccessor === table.accessor && !seen.has(m2m.inverse)) {
			seen.add(m2m.inverse);
			result.push({
				name: m2m.inverse,
				targetTable: m2m.leftTable,
				targetAccessor: m2m.leftAccessor,
				fkColumn: m2m.rightFkColumn,
				fkSqlColumn: m2m.rightFkColumn,
				targetColumn: m2mTargetColumn(manifest, m2m.leftAccessor),
				cardinality: "many",
				inverse: m2m.as,
			});
		}
	}

	return result;
}

/**
 * Whether `rel` is an owned to-one FK relation whose local column(s) are all
 * NOT NULL, so an unfiltered `with` include is guaranteed to resolve to a row.
 */
export function isRequiredOneRelation(
	table: ManifestTable,
	rel: ManifestRelation,
): boolean {
	if (rel.cardinality !== "one") return false;

	const fkSqlColumns = rel.fkSqlColumns;
	if (fkSqlColumns && fkSqlColumns.length > 0) {
		const fkTsColumns = rel.fkColumns ?? fkSqlColumns;
		const matchingFk = table.foreignKeys?.some(
			(fk) =>
				fk.targetTable === rel.targetTable &&
				fk.columns.length === fkSqlColumns.length &&
				fk.columns.every((col, index) => col === fkSqlColumns[index]),
		);
		if (!matchingFk) return false;

		if (rel.targetAccessor === table.accessor) {
			const relIndex = table.relations.findIndex(
				(r) => r.name === rel.name,
			);
			const ownedTwinBefore = table.relations.some(
				(other, index) =>
					index < relIndex &&
					other.name === rel.inverse &&
					other.inverse === rel.name &&
					other.fkSqlColumns?.length === fkSqlColumns.length &&
					other.fkSqlColumns.every(
						(col, i) => col === fkSqlColumns[i],
					),
			);
			if (ownedTwinBefore) return false;
		}

		return fkSqlColumns.every((sqlCol, index) => {
			const tsCol = fkTsColumns[index];
			const col = table.columns.find(
				(c) =>
					c.sqlName === sqlCol ||
					(tsCol !== undefined && c.tsName === tsCol),
			);
			return col !== undefined && col.nullable === false;
		});
	}

	const col = table.columns.find(
		(c) =>
			c.kind === "fk" &&
			(c.tsName === rel.fkColumn || c.sqlName === rel.fkSqlColumn),
	);
	if (!col) return false;
	if (col.fkAs !== undefined) {
		if (col.fkAs !== rel.name) return false;
	} else if (col.fkInverse === rel.name) {
		return false;
	}
	return col.nullable === false;
}
