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

function trimCommentsAndSemicolons(source) {
	let text = source.trim();
	while (text.startsWith(";")) text = text.slice(1).trim();
	let changed = true;
	while (changed) {
		changed = false;
		if (text.endsWith(";")) {
			text = text.slice(0, -1).trim();
			changed = true;
			continue;
		}
		if (text.endsWith("*/")) {
			const open = text.lastIndexOf("/*");
			if (open >= 0) {
				text = text.slice(0, open).trim();
				changed = true;
			}
		}
	}
	return text;
}

function unwrapOuterParens(source) {
	let text = trimCommentsAndSemicolons(source);
	while (text.startsWith("(") && text.endsWith(")")) {
		if (!outerParenMatchesEnd(text)) break;
		text = trimCommentsAndSemicolons(text.slice(1, -1));
	}
	return text;
}

function outerParenMatchesEnd(text) {
	let round = 0;
	let square = 0;
	let curly = 0;
	let canStartRegex = true;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		const next = text[index + 1];
		if (char === "/" && next === "/") {
			index = skipLineComment(text, index) - 1;
			continue;
		}
		if (char === "/" && next === "*") {
			index = skipBlockComment(text, index) - 1;
			continue;
		}
		if (char === "'" || char === '"' || char === "`") {
			index = (char === "`" ? skipTemplateLiteral(text, index) : skipQuotedLiteral(text, index)) - 1;
			canStartRegex = false;
			continue;
		}
		if (char === "/" && canStartRegex) {
			index = skipRegexLiteral(text, index) - 1;
			canStartRegex = false;
			continue;
		}
		if (isIdentifierStart(char)) {
			const end = readIdentifier(text, index);
			canStartRegex = REGEX_PREFIX_KEYWORDS.has(text.slice(index, end));
			index = end - 1;
			continue;
		}
		if (isDecimalDigit(char)) {
			index = skipNumberLiteral(text, index) - 1;
			canStartRegex = false;
			continue;
		}
		if (char === "(") {
			round += 1;
			canStartRegex = true;
		} else if (char === ")") {
			round -= 1;
			if (round === 0 && square === 0 && curly === 0) return index === text.length - 1;
			canStartRegex = false;
		} else if (char === "[") {
			square += 1;
			canStartRegex = true;
		} else if (char === "]") {
			square -= 1;
			canStartRegex = false;
		} else if (char === "{") {
			curly += 1;
			canStartRegex = true;
		} else if (char === "}") {
			curly -= 1;
			canStartRegex = false;
		} else if (!/\s/u.test(char)) {
			canStartRegex = isExpressionOperator(char) || char === ",";
		}
	}
	return false;
}

export function isAssignmentExpression(source) {
	const text = unwrapOuterParens(source);
	if (!text) return false;
	let round = 0;
	let square = 0;
	let curly = 0;
	let canStartRegex = true;
	let lastSignificant = "";
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		const next = text[index + 1];
		if (char === "/" && next === "/") {
			index = skipLineComment(text, index) - 1;
			continue;
		}
		if (char === "/" && next === "*") {
			index = skipBlockComment(text, index) - 1;
			continue;
		}
		if (/\s/u.test(char)) continue;
		if (char === "'" || char === '"' || char === "`") {
			index = (char === "`" ? skipTemplateLiteral(text, index) : skipQuotedLiteral(text, index)) - 1;
			canStartRegex = false;
			lastSignificant = char;
			continue;
		}
		if (char === "/" && canStartRegex) {
			index = skipRegexLiteral(text, index) - 1;
			canStartRegex = false;
			lastSignificant = char;
			continue;
		}
		if (isIdentifierStart(char)) {
			const end = readIdentifier(text, index);
			const token = text.slice(index, end);
			canStartRegex = lastSignificant !== "." && REGEX_PREFIX_KEYWORDS.has(token);
			lastSignificant = text[end - 1];
			index = end - 1;
			continue;
		}
		if (isDecimalDigit(char)) {
			index = skipNumberLiteral(text, index) - 1;
			canStartRegex = false;
			lastSignificant = char;
			continue;
		}
		if (round === 0 && square === 0 && curly === 0) {
			const three = text.slice(index, index + 3);
			const four = text.slice(index, index + 4);
			if (four === ">>>=") return true;
			if (isThreeCharAssign(three)) return true;
			const two = text.slice(index, index + 2);
			if (two === "=>" || char === ",") return false;
			if (char === "?" && two !== "?." && two !== "??") return false;
			if (three === "===" || three === "!==") {
				index += 2;
				canStartRegex = true;
				lastSignificant = "=";
				continue;
			}
			if (isComparisonPrefix(char) && next === "=") {
				index += 1;
				canStartRegex = true;
				lastSignificant = "=";
				continue;
			}
			if (isTwoCharAssign(two) || char === "=") return true;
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
	return false;
}
