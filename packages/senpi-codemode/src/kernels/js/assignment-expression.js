import {
	REGEX_PREFIX_KEYWORDS,
	isDecimalDigit,
	isExpressionOperator,
	isIdentifierStart,
	readIdentifier,
	skipBlockComment,
	skipLineComment,
	skipNumberLiteral,
	skipQuotedLiteral,
	skipRegexLiteral,
	skipTemplateLiteral,
} from "./js-source-scan.js";

function isThreeCharAssign(op) {
	return op === "<<=" || op === ">>=" || op === "**=" || op === "&&=" || op === "||=" || op === "??=";
}

function isTwoCharAssign(op) {
	return op === "+=" || op === "-=" || op === "*=" || op === "/=" || op === "%=" || op === "&=" || op === "^=" || op === "|=";
}

function isComparisonPrefix(char) {
	return char === "=" || char === "!" || char === "<" || char === ">";
}

function scanLexical(source, visitor) {
	let round = 0;
	let square = 0;
	let curly = 0;
	let canStartRegex = true;
	let lastSignificant = "";
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index];
		const next = source[index + 1];
		if (char === "/" && next === "/") {
			index = skipLineComment(source, index) - 1;
			continue;
		}
		if (char === "/" && next === "*") {
			index = skipBlockComment(source, index) - 1;
			continue;
		}
		if (/\s/u.test(char)) continue;
		const atTop = round === 0 && square === 0 && curly === 0;
		if (char === "'" || char === '"' || char === "`") {
			const end = char === "`" ? skipTemplateLiteral(source, index) : skipQuotedLiteral(source, index);
			if (visitor({ kind: "literal", start: index, end, atTop }) === false) return;
			canStartRegex = false;
			lastSignificant = char;
			index = end - 1;
			continue;
		}
		if (char === "/" && canStartRegex) {
			const end = skipRegexLiteral(source, index);
			if (visitor({ kind: "literal", start: index, end, atTop }) === false) return;
			canStartRegex = false;
			lastSignificant = char;
			index = end - 1;
			continue;
		}
		if (isIdentifierStart(char)) {
			const end = readIdentifier(source, index);
			const token = source.slice(index, end);
			if (visitor({ kind: "ident", start: index, end, atTop }) === false) return;
			canStartRegex = lastSignificant !== "." && REGEX_PREFIX_KEYWORDS.has(token);
			lastSignificant = source[end - 1];
			index = end - 1;
			continue;
		}
		if (isDecimalDigit(char)) {
			const end = skipNumberLiteral(source, index);
			if (visitor({ kind: "literal", start: index, end, atTop }) === false) return;
			canStartRegex = false;
			lastSignificant = char;
			index = end - 1;
			continue;
		}
		const action = visitor({ kind: "punct", char, next, start: index, end: index + 1, atTop });
		if (action === false) return;
		if (typeof action === "number" && action > 0) {
			index += action;
			canStartRegex = true;
			lastSignificant = source[index];
			continue;
		}
		if (char === "(") round += 1;
		else if (char === ")") round = Math.max(0, round - 1);
		else if (char === "[") square += 1;
		else if (char === "]") square = Math.max(0, square - 1);
		else if (char === "{") curly += 1;
		else if (char === "}") curly = Math.max(0, curly - 1);
		canStartRegex = char === "(" || char === "[" || char === "{" || isExpressionOperator(char) || char === ",";
		lastSignificant = char;
	}
}

function stripOuterTrivia(source) {
	let firstStart = -1;
	let lastEnd = 0;
	scanLexical(source, (token) => {
		if (token.kind === "punct" && token.char === ";" && token.atTop) return;
		if (firstStart === -1) firstStart = token.start;
		lastEnd = token.end;
	});
	return firstStart === -1 ? "" : source.slice(firstStart, lastEnd);
}

function outerParenMatchesEnd(text) {
	let round = 0;
	let square = 0;
	let curly = 0;
	let matched = false;
	scanLexical(text, (token) => {
		if (token.kind !== "punct") return;
		if (token.char === "(") round += 1;
		else if (token.char === ")") {
			round -= 1;
			if (round === 0 && square === 0 && curly === 0) {
				matched = token.start === text.length - 1;
				return false;
			}
		} else if (token.char === "[") square += 1;
		else if (token.char === "]") square -= 1;
		else if (token.char === "{") curly += 1;
		else if (token.char === "}") curly -= 1;
	});
	return matched;
}

function unwrapOuterParens(source) {
	let text = stripOuterTrivia(source);
	while (text.startsWith("(") && text.endsWith(")")) {
		if (!outerParenMatchesEnd(text)) break;
		text = stripOuterTrivia(text.slice(1, -1));
	}
	return text;
}

export function isAssignmentExpression(source) {
	const text = unwrapOuterParens(source);
	if (!text) return false;
	let lastComma = -1;
	let sawAssignment = false;
	let sawNonAssignBarrier = false;
	scanLexical(text, (token) => {
		if (token.kind !== "punct" || !token.atTop) return;
		const { char, next, start } = token;
		if (char === ",") {
			lastComma = start;
			return;
		}
		if (lastComma !== -1 || sawNonAssignBarrier || sawAssignment) return;
		const four = text.slice(start, start + 4);
		if (four === ">>>=") {
			sawAssignment = true;
			return 3;
		}
		const three = text.slice(start, start + 3);
		if (isThreeCharAssign(three)) {
			sawAssignment = true;
			return 2;
		}
		const two = text.slice(start, start + 2);
		if (two === "=>" || (char === "?" && two !== "?." && two !== "??")) {
			sawNonAssignBarrier = true;
			return;
		}
		if (three === "===" || three === "!==") return 2;
		if (isComparisonPrefix(char) && next === "=") return 1;
		if (isTwoCharAssign(two)) {
			sawAssignment = true;
			return 1;
		}
		if (char === "=") sawAssignment = true;
	});
	if (lastComma >= 0) return isAssignmentExpression(text.slice(lastComma + 1));
	return sawAssignment && !sawNonAssignBarrier;
}
