const HEAD_RECORD = "# branch.oid ";

export interface StatusRecords {
	readonly head: string | undefined;
	readonly untracked: string[];
	readonly tracked: string[];
	readonly untrackedFromIndex: string[];
}

export function parseStatus(stdout: string): StatusRecords {
	let head: string | undefined;
	const untracked: string[] = [];
	const tracked: string[] = [];
	const untrackedFromIndex: string[] = [];
	const records = stdout.split("\0");
	for (let index = 0; index < records.length; index++) {
		const record = records[index] ?? "";
		if (record.startsWith(HEAD_RECORD)) head = record.slice(HEAD_RECORD.length);
		else if (record.startsWith("? ")) untracked.push(record.slice(2));
		else if (record.startsWith("1 D")) untrackedFromIndex.push(pathAfterFields(record, 8));
		else if (record.startsWith("1 ")) tracked.push(pathAfterFields(record, 8));
		else if (record.startsWith("u ")) tracked.push(pathAfterFields(record, 10));
		else if (record.startsWith("2 ")) {
			tracked.push(pathAfterFields(record, 9));
			index += 1;
		}
	}
	return { head, untracked, tracked, untrackedFromIndex };
}

export function parseNameStatus(stdout: string): { readonly added: string[]; readonly deleted: string[] } {
	const added: string[] = [];
	const deleted: string[] = [];
	const fields = stdout.split("\0");
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const path = fields[index + 1] ?? "";
		if (fields[index] === "D") deleted.push(path);
		else added.push(path);
	}
	return { added, deleted };
}

function pathAfterFields(record: string, fields: number): string {
	let offset = 0;
	for (let field = 0; field < fields; field++) {
		const space = record.indexOf(" ", offset);
		if (space === -1) return "";
		offset = space + 1;
	}
	return record.slice(offset);
}
