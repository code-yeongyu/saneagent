/**
 * Tests for terminal image detection and line handling
 */

import assert from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Image } from "../src/components/image.ts";
import { detectTerminalCapabilities, outerKittyGraphicsMode } from "../src/terminal-capabilities.ts";
import {
	buildKittyPlaceholderRow,
	cropKittyImageLine,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	detectCapabilities,
	encodeITerm2,
	encodeKitty,
	getCapabilities,
	getCellDimensions,
	getKittyImageMetadata,
	getKittyImagePlacement,
	hyperlink,
	imageFallback,
	isImageLine,
	registerKittyImageMetadata,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	type TmuxPassthroughState,
	wrapTmuxPassthrough,
} from "../src/terminal-image.ts";
import { visibleWidth } from "../src/utils.ts";

const ENV_KEYS = [
	"TERM",
	"TERM_PROGRAM",
	"TERMINAL_EMULATOR",
	"COLORTERM",
	"TMUX",
	"TMUX_PANE",
	"KITTY_WINDOW_ID",
	"GHOSTTY_RESOURCES_DIR",
	"WEZTERM_PANE",
	"ITERM_SESSION_ID",
	"WT_SESSION",
	"VSCODE_IPC_HOOK_CLI",
	"VSCODE_GIT_IPC_HANDLE",
	"CMUX_WORKSPACE_ID",
	"WARP_SESSION_ID",
	"WARP_TERMINAL_SESSION_UUID",
	"REX_SESSION",
	"REX_BLOCK",
	"PI_TUI_TMUX_KITTY_PLACEMENT",
	"PI_HYPERLINKS",
	"PI_IMAGE_PROTOCOL",
	"PI_TRUE_COLOR",
] as const;

const tmuxPassthroughOff = (): TmuxPassthroughState => ({ allowPassthrough: "off", clientTermname: "" });

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
	const saved: Record<string, string | undefined> = {};
	for (const key of ENV_KEYS) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
	try {
		for (const [k, v] of Object.entries(overrides)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		return fn();
	} finally {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
}

describe("isImageLine", () => {
	// Image sequences are detected anywhere in a line, not only at its start: a startsWith() check once
	// let a 300k-char line of base64 reach the width check and crash the renderer.
	const imageLines: ReadonlyArray<readonly [name: string, line: string]> = [
		["iTerm2 sequence at start of line", "\x1b]1337;File=size=100,100;inline=1:base64encodeddata==\x07"],
		[
			"iTerm2 sequence with text before it",
			"Some text \x1b]1337;File=size=100,100;inline=1:base64data==\x07 more text",
		],
		[
			"iTerm2 sequence in middle of line",
			"Text before image...\x1b]1337;File=inline=1:verylongbase64data==...text after",
		],
		["iTerm2 sequence at end of line", "Regular text ending with \x1b]1337;File=inline=1:base64data==\x07"],
		["minimal iTerm2 sequence", "\x1b]1337;File=:\x07"],
		["Kitty sequence at start of line", "\x1b_Ga=T,f=100,t=f,d=base64data...\x1b\\\x1b_Gm=i=1;\x1b\\"],
		["Kitty sequence with text before it", "Output: \x1b_Ga=T,f=100;data...\x1b\\\x1b_Gm=i=1;\x1b\\"],
		["Kitty sequence with padding", "  \x1b_Ga=T,f=100...\x1b\\\x1b_Gm=i=1;\x1b\\  "],
		[
			"iTerm2 sequence in a 300k-char line",
			`Text prefix \x1b]1337;File=size=800,600;inline=1:${"A".repeat(300000)} suffix`,
		],
		["Kitty sequence in a 58649-char line", `Text\x1b_Ga=T,f=100${"A".repeat(58649 - 19)}End`],
		["read tool output with an image", "Read image file [image/jpeg]\x1b]1337;File=inline=1:base64data==\x07"],
		["iTerm2 sequence after ANSI codes", "\x1b[31mError output \x1b]1337;File=inline=1:image==\x07"],
		["Kitty sequence after ANSI codes", "\x1b[33mWarning\x1b[0m: \x1b_Ga=T,data...\x1b\\"],
		["Kitty sequence followed by ANSI codes", "\x1b_Ga=T,f=100:data...\x1b\\\x1b_Gm=i=1;\x1b\\\x1b[0m reset"],
		[
			"both Kitty and iTerm2 sequences",
			"Kitty: \x1b_Ga=T...\x1b\\\x1b_Gm=i=1;\x1b\\ iTerm2: \x1b]1337;File=inline=1:data==\x07",
		],
		["several image segments", "Start \x1b]1337;File=img1==\x07 middle \x1b]1337;File=img2==\x07 end"],
	];
	for (const [name, line] of imageLines) {
		it(`detects ${name}`, () => {
			assert.strictEqual(isImageLine(line), true);
		});
	}

	const plainLines: ReadonlyArray<readonly [name: string, line: string]> = [
		["plain text", "This is just a regular text line without any escape sequences"],
		["long plain text", "A".repeat(100000)],
		["only ANSI codes", "\x1b[31mRed text\x1b[0m and \x1b[32mgreen text\x1b[0m"],
		["cursor movement codes", "\x1b[1A\x1b[2KLine cleared and moved up"],
		["iTerm2 marker without ESC", "Some text with ]1337;File but missing ESC at start"],
		["Kitty marker without ESC", "Some text with _G but missing ESC at start"],
		["an empty line", ""],
		["a newline", "\n"],
		["two newlines", "\n\n"],
		["a path containing File and 1337", "/path/to/File_1337_backup/image.jpg"],
		["a path containing 1337File", "~/Documents/1337File_backup.png"],
		["a path containing _G", "./_G_test_file.txt"],
	];
	for (const [name, line] of plainLines) {
		it(`does not detect an image in ${name}`, () => {
			assert.strictEqual(isImageLine(line), false);
		});
	}
});

describe("detectCapabilities", () => {
	it("defaults to hyperlinks: false for unknown terminals", () => {
		withEnv({}, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("applies environment overrides", () => {
		assert.deepStrictEqual(
			withEnv({ PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty", PI_TRUE_COLOR: "1" }, () => detectCapabilities()),
			{ images: "kitty", trueColor: true, hyperlinks: true },
		);
		assert.deepStrictEqual(
			withEnv({ TERM_PROGRAM: "iterm.app", PI_HYPERLINKS: "0", PI_IMAGE_PROTOCOL: "none", PI_TRUE_COLOR: "0" }, () =>
				detectCapabilities(),
			),
			{ images: null, trueColor: false, hyperlinks: false },
		);
	});

	it("preserves auto-detection for auto environment overrides", () => {
		assert.deepStrictEqual(
			withEnv(
				{
					TERM_PROGRAM: "ghostty",
					PI_HYPERLINKS: "auto",
					PI_IMAGE_PROTOCOL: "auto",
					PI_TRUE_COLOR: "auto",
				},
				() => detectCapabilities(),
			),
			{ images: "kitty", trueColor: true, hyperlinks: true },
		);
	});

	it("applies and clears programmatic overrides", () => {
		withEnv({ PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty", PI_TRUE_COLOR: "1" }, () => {
			setCapabilityOverrides({ images: null, trueColor: false, hyperlinks: false });
			try {
				assert.deepStrictEqual(getCapabilities(), { images: null, trueColor: false, hyperlinks: false });
				setCapabilityOverrides({});
				assert.deepStrictEqual(getCapabilities(), { images: "kitty", trueColor: true, hyperlinks: true });
			} finally {
				setCapabilityOverrides({});
				resetCapabilitiesCache();
			}
		});
	});

	it("bypasses the tmux probe when hyperlinks are overridden", () => {
		let probed = false;
		const caps = withEnv(
			{ TMUX: "/tmp/tmux-1000/default,1234,0", PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty" },
			() =>
				detectCapabilities(() => {
					probed = true;
					return false;
				}),
		);
		assert.strictEqual(probed, false);
		assert.strictEqual(caps.hyperlinks, true);
		assert.strictEqual(caps.images, "kitty");
	});

	it("enables hyperlinks under tmux when the client forwards them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities(() => true, tmuxPassthroughOff);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);
		});
	});

	it("disables hyperlinks under tmux when the client does not forward them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities(() => false, tmuxPassthroughOff);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("checks tmux capability when TERM starts with 'tmux'", () => {
		withEnv({ TERM: "tmux-256color", TERM_PROGRAM: "iterm.app" }, () => {
			const caps = detectCapabilities(() => true, tmuxPassthroughOff);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);

			const caps2 = detectCapabilities(() => false, tmuxPassthroughOff);
			assert.strictEqual(caps2.hyperlinks, false);
		});
	});

	it("forces hyperlinks: false when TERM starts with 'screen'", () => {
		withEnv({ TERM: "screen-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables hyperlinks for Ghostty", () => {
		withEnv({ TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("does not disable Ghostty images solely because cmux is present", () => {
		withEnv({ TERM_PROGRAM: "ghostty", CMUX_WORKSPACE_ID: "workspace" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for Kitty", () => {
		withEnv({ KITTY_WINDOW_ID: "1" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for WezTerm", () => {
		withEnv({ WEZTERM_PANE: "0" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables images and hyperlinks for Warp via TERM_PROGRAM", () => {
		withEnv({ TERM_PROGRAM: "WarpTerminal" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables images and hyperlinks for Warp via WARP_SESSION_ID", () => {
		withEnv({ WARP_SESSION_ID: "some-session-id" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables images and hyperlinks for Warp via WARP_TERMINAL_SESSION_UUID", () => {
		withEnv({ WARP_TERMINAL_SESSION_UUID: "d0e1a2e5-7ca7-44cd-9037-ac7222011161" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("disables images for Warp inside tmux", () => {
		withEnv(
			{
				TERM_PROGRAM: "WarpTerminal",
				TMUX: "/tmp/tmux-1000/default,1234,0",
				TERM: "tmux-256color",
			},
			() => {
				const caps = detectCapabilities(() => true, tmuxPassthroughOff);
				assert.strictEqual(caps.images, null);
				assert.strictEqual(caps.hyperlinks, true);
			},
		);
	});

	it("enables Kitty images under tmux when passthrough is on and the outer terminal supports them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(
				() => true,
				() => ({ allowPassthrough: "on", clientTermname: "xterm-ghostty" }),
			);
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.tmuxPassthrough, true);
			assert.strictEqual(caps.kittyUnicodePlaceholders, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("keeps direct WezTerm placement disabled under tmux", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(
				() => true,
				() => ({ allowPassthrough: "on", clientTermname: "wezterm" }),
			);
			assert.strictEqual(caps.images, null);
			assert.strictEqual(caps.tmuxPassthrough, undefined);
		});
	});

	it("honors only explicit safe terminal identity overrides", () => {
		withEnv(
			{ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color", PI_TUI_TMUX_KITTY_TERMINAL: "kitty" },
			() => {
				const caps = detectCapabilities(
					() => true,
					() => ({ allowPassthrough: "on", clientTermname: "xterm-256color" }),
				);
				assert.strictEqual(caps.images, "kitty");
				assert.strictEqual(caps.kittyUnicodePlaceholders, true);
			},
		);
		withEnv(
			{ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color", PI_TUI_TMUX_KITTY_TERMINAL: "wezterm" },
			() => {
				const caps = detectCapabilities(
					() => true,
					() => ({ allowPassthrough: "on", clientTermname: "xterm-256color" }),
				);
				assert.strictEqual(caps.images, null);
			},
		);
	});

	it("adopts tmux-reported client cell size for image sizing", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			try {
				const caps = detectCapabilities(
					() => true,
					() => ({
						allowPassthrough: "on",
						clientTermname: "xterm-ghostty",
						cellWidthPx: 11,
						cellHeightPx: 23,
					}),
				);
				assert.strictEqual(caps.images, "kitty");
				assert.deepStrictEqual(getCellDimensions(), { widthPx: 11, heightPx: 23 });
			} finally {
				setCellDimensions({ widthPx: 9, heightPx: 18 });
			}
		});
	});

	it("keeps default cell size when tmux does not report one", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			detectCapabilities(
				() => true,
				() => ({ allowPassthrough: "on", clientTermname: "xterm-ghostty" }),
			);
			assert.deepStrictEqual(getCellDimensions(), { widthPx: 9, heightPx: 18 });
		});
	});

	it("enables Kitty images under tmux when passthrough is set to all", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(
				() => false,
				() => ({ allowPassthrough: "all", clientTermname: "xterm-kitty" }),
			);
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.tmuxPassthrough, true);
		});
	});

	it("keeps images disabled under tmux when passthrough is off", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(
				() => true,
				() => ({ allowPassthrough: "off", clientTermname: "xterm-ghostty" }),
			);
			assert.strictEqual(caps.images, null);
			assert.strictEqual(caps.tmuxPassthrough, undefined);
		});
	});

	it("keeps images disabled under tmux passthrough when the outer terminal is unknown", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(
				() => true,
				() => ({ allowPassthrough: "on", clientTermname: "xterm-256color" }),
			);
			assert.strictEqual(caps.images, null);
		});
	});

	it("does not trust stale environment hints for a generic live tmux client", () => {
		withEnv(
			{
				TMUX: "/tmp/tmux-1000/default,1234,0",
				TERM: "tmux-256color",
				GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty",
			},
			() => {
				const caps = detectCapabilities(
					() => true,
					() => ({ allowPassthrough: "on", clientTermname: "xterm-256color" }),
				);
				assert.strictEqual(caps.images, null);
				assert.strictEqual(caps.tmuxPassthrough, undefined);
			},
		);
	});

	it("enables hyperlinks for iTerm2", () => {
		withEnv({ TERM_PROGRAM: "iterm.app" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for VSCode", () => {
		withEnv({ TERM_PROGRAM: "vscode" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables Alacritty capabilities for Zed", () => {
		withEnv({ TERM_PROGRAM: "zed" }, () => {
			assert.deepStrictEqual(detectCapabilities(), { images: null, trueColor: true, hyperlinks: true });
		});
	});

	it("enables truecolor and hyperlinks for Windows Terminal outside multiplexers", () => {
		withEnv({ WT_SESSION: "session", TERM: "xterm-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables truecolor without hyperlinks for JetBrains terminal", () => {
		withEnv({ TERMINAL_EMULATOR: "JetBrains-JediTerm", TERM: "xterm-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("does not inherit Windows Terminal truecolor through tmux", () => {
		withEnv({ WT_SESSION: "session", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(() => false, tmuxPassthroughOff);
			assert.strictEqual(caps.trueColor, false);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("trusts explicit truecolor hints through tmux", () => {
		withEnv({ COLORTERM: "truecolor", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(() => false, tmuxPassthroughOff);
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("detects truecolor from direct-color TERM values", () => {
		withEnv({ TERM: "xterm-direct" }, () => {
			assert.strictEqual(detectCapabilities(() => false).trueColor, true);
		});
	});
});

describe("iTerm2 image encoding", () => {
	it("includes the decoded payload size in OSC 1337 metadata", () => {
		const sequence = encodeITerm2("AAAA", { width: 2, height: "auto" });
		assert.strictEqual(sequence, "\x1b]1337;File=inline=1;size=3;width=2;height=auto:AAAA\x07");
	});
});

describe("Kitty image cursor movement", () => {
	it("can request no terminal-side cursor movement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const sequence = encodeKitty("AAAA", { columns: 2, rows: 2, moveCursor: false });
			assert.ok(sequence.startsWith("\x1b_Ga=T,f=100,q=2,C=1,c=2,r=2;"));
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("suppresses Kitty replies for delete commands", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			assert.strictEqual(deleteKittyImage(42), "\x1b_Ga=d,d=I,i=42,q=2\x1b\\");
			assert.strictEqual(deleteAllKittyImages(), "\x1b_Ga=d,d=A,q=2\x1b\\");
			assert.strictEqual(deleteAllKittyPlacements(), "\x1b_Ga=d,d=a,q=2\x1b\\");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("preserves renderImage's default terminal-side cursor movement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2 });
			assert.ok(result);
			assert.ok(!result.sequence.includes(",C=1,"));
			assert.strictEqual(result.rows, 2);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("can opt renderImage into no terminal-side cursor movement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2, moveCursor: false });
			assert.ok(result);
			assert.ok(result.sequence.includes(",C=1,"));
			assert.strictEqual(result.rows, 2);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("registers metadata and crops a partially visible placement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage(
				"AAAA",
				{ widthPx: 100, heightPx: 100 },
				{ maxWidthCells: 3, imageId: 42, moveCursor: false },
			);
			assert.ok(result);
			assert.deepStrictEqual(getKittyImageMetadata(result.sequence), {
				imageId: 42,
				columns: 3,
				rows: 3,
				widthPx: 100,
				heightPx: 100,
			});
			assert.ok(cropKittyImageLine(result.sequence, 2, 1).includes("y=66,h=34,r=1"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("creates placement-only commands for uploaded and cropped images", () => {
		registerKittyImageMetadata({ imageId: 42, columns: 3, rows: 3, widthPx: 100, heightPx: 100 });
		const transmission = encodeKitty("A".repeat(8192), {
			columns: 3,
			rows: 3,
			imageId: 42,
			moveCursor: false,
		});
		const line = `left ${cropKittyImageLine(transmission, 2, 1)} right`;
		const placement = getKittyImagePlacement(line);
		assert.ok(placement);
		assert.strictEqual(placement.transmissionBytes, line.length - "left ".length - " right".length);
		assert.strictEqual(placement.estimatedDecodedBytes, 100 * 100 * 4);
		assert.strictEqual(placement.sequence, "\x1b_Ga=p,q=2,C=1,c=3,i=42,y=66,h=34,r=1\x1b\\");
		assert.strictEqual(placement.replacementLine, `left ${placement.sequence} right`);
		assert.ok(!placement.replacementLine.includes("AAAA"));
	});

	it("honors maxHeightCells by reducing rendered width", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 10, heightPx: 100 }, { maxWidthCells: 10, maxHeightCells: 5 });
			assert.ok(result);
			assert.strictEqual(result.rows, 5);
			assert.ok(result.sequence.includes(",c=1,r=5"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("caps Image component height to a square pixel box by default", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		try {
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 10 },
				{ widthPx: 10, heightPx: 100 },
			);
			const lines = image.render(12);
			assert.strictEqual(lines.length, 5);
			assert.ok(lines[0].includes(",c=1,r=5"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("places image sequence on first line with empty padding rows", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const lines = image.render(4);
			const imageId = image.getImageId();
			assert.strictEqual(typeof imageId, "number");
			assert.ok(lines[0].startsWith("\x1b_G"));
			assert.ok(lines[0].includes(",C=1,"));
			assert.ok(lines[0].includes(`,i=${imageId}`));
			assert.ok(lines[0].endsWith("\x1b\\"));
			assert.deepStrictEqual(lines.slice(1, lines.length), [""]);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("truncates long image fallback lines to render width", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		try {
			const longPath = join(
				homedir(),
				"images",
				`${"generated-image-with-a-very-long-absolute-path".repeat(4)}.png`,
			);
			const width = 40;
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => `\x1b[33m${value}\x1b[0m` },
				{ filename: longPath },
				{ widthPx: 1280, heightPx: 720 },
			);
			const lines = image.render(width);
			assert.strictEqual(lines.length, 1);
			assert.ok(
				visibleWidth(lines[0]) <= width,
				`fallback line wider than ${width}: visible=${visibleWidth(lines[0])} raw=${JSON.stringify(lines[0])}`,
			);
			assert.ok(lines[0].includes("..."), "expected ellipsis when truncating long fallback path");
			assert.ok(lines[0].includes("~"), "expected home-shortened path in fallback");
		} finally {
			resetCapabilitiesCache();
		}
	});
});

// #8938: reduce Kitty placement distortion without shrinking iTerm2 reservations.
describe("image cell sizing", () => {
	afterEach(() => {
		resetCapabilitiesCache();
		setCellDimensions({ widthPx: 9, heightPx: 18 });
	});

	describe("Kitty", () => {
		beforeEach(() => {
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		});

		it("reserves at least one Kitty row for thin images", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const result = renderImage("AAAA", { widthPx: 1200, heightPx: 12 }, { maxWidthCells: 60 });
			assert.ok(result);
			assert.strictEqual(result.rows, 1);
			assert.ok(result.sequence.includes(",c=60,r=1;"));
		});

		it("keeps Kitty placement, reserved lines, and cropping metadata consistent across width changes", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 60, imageId: 8938 },
				{ widthPx: 615, heightPx: 86 },
			);
			const lines = image.render(62);
			assert.strictEqual(lines.length, 4);
			assert.deepStrictEqual(lines.slice(1), ["", "", ""]);
			assert.ok(lines[0].includes(",c=60,r=4,i=8938;"));
			assert.deepStrictEqual(getKittyImageMetadata(lines[0]), {
				imageId: 8938,
				columns: 60,
				rows: 4,
				widthPx: 615,
				heightPx: 86,
			});
			const cropped = cropKittyImageLine(lines[0], 1, 2);
			assert.strictEqual(
				getKittyImagePlacement(cropped)?.sequence,
				"\x1b_Ga=p,q=2,C=1,c=60,i=8938,y=21,h=44,r=2\x1b\\",
			);

			const narrowerLines = image.render(32);
			assert.strictEqual(narrowerLines.length, 2);
			assert.ok(narrowerLines[0].includes(",c=30,r=2,i=8938;"));
			assert.strictEqual(getKittyImageMetadata(narrowerLines[0])?.rows, 2);
		});

		it("keeps the ceiling placement when rounding down would increase distortion", () => {
			setCellDimensions({ widthPx: 15, heightPx: 28 });
			const result = renderImage("AAAA", { widthPx: 615, heightPx: 86 }, { maxWidthCells: 60 });
			assert.ok(result);
			assert.strictEqual(result.rows, 5);
			assert.ok(result.sequence.includes(",c=60,r=5;"));
		});

		it("keeps height-limited Kitty columns, reservations, and crop metadata consistent", () => {
			setCellDimensions({ widthPx: 14, heightPx: 28 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 30, imageId: 8938 },
				{ widthPx: 400, heightPx: 900 },
			);
			const lines = image.render(32);
			assert.strictEqual(lines.length, 15);
			assert.ok(lines[0].includes(",c=13,r=15,i=8938;"));
			assert.deepStrictEqual(getKittyImageMetadata(lines[0]), {
				imageId: 8938,
				columns: 13,
				rows: 15,
				widthPx: 400,
				heightPx: 900,
			});
			assert.strictEqual(
				getKittyImagePlacement(cropKittyImageLine(lines[0], 1, 2))?.sequence,
				"\x1b_Ga=p,q=2,C=1,c=13,i=8938,y=60,h=120,r=2\x1b\\",
			);
			const narrowerLines = image.render(22);
			assert.strictEqual(narrowerLines.length, 10);
			assert.ok(narrowerLines[0].includes(",c=9,r=10,i=8938;"));
		});

		it("chooses thin Kitty widths by proportions while keeping at least one column", () => {
			setCellDimensions({ widthPx: 1, heightPx: 1 });
			for (const [widthPx, columns] of [
				[1, 1],
				[140, 1],
				[149, 2],
			]) {
				const result = renderImage("AAAA", { widthPx, heightPx: 1000 }, { maxWidthCells: 30, maxHeightCells: 10 });
				assert.ok(result);
				assert.strictEqual(result.columns, columns);
				assert.strictEqual(result.rows, 10);
				assert.ok(result.sequence.includes(`,c=${columns},r=10;`));
			}
		});
	});

	describe("iTerm2", () => {
		beforeEach(() => {
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		});

		it("keeps iTerm2's ceiling width when height-limited", () => {
			setCellDimensions({ widthPx: 14, heightPx: 28 });
			const result = renderImage("AAAA", { widthPx: 400, heightPx: 900 }, { maxWidthCells: 30, maxHeightCells: 15 });
			assert.ok(result);
			assert.strictEqual(result.columns, 14);
			assert.strictEqual(result.rows, 15);
			assert.strictEqual(result.sequence, "\x1b]1337;File=inline=1;size=3;width=14;height=auto:AAAA\x07");
		});

		it("keeps iTerm2's ceiling-based reserved lines and cursor offset", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 60 },
				{ widthPx: 615, heightPx: 86 },
			);
			assert.deepStrictEqual(image.render(62), [
				"",
				"",
				"",
				"",
				"\x1b[4A\x1b]1337;File=inline=1;size=3;width=60;height=auto:AAAA\x07",
			]);
		});
	});
});

describe("imageFallback", () => {
	it("shortens home-prefixed absolute paths without hyperlinks", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		try {
			const abs = join(homedir(), ".pi", "agent", "shot.png");
			const result = imageFallback("image/png", { widthPx: 1280, heightPx: 720 }, abs);
			assert.strictEqual(result, "[Image: ~/.pi/agent/shot.png [image/png] 1280x720]");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("wraps shortened absolute paths in OSC 8 file links when hyperlinks are enabled", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		try {
			const abs = join(homedir(), ".pi", "agent", "shot.png");
			const result = imageFallback("image/png", { widthPx: 10, heightPx: 10 }, abs);
			assert.ok(result.includes("\x1b]8;;file://"), "expected OSC 8 file link");
			assert.ok(
				result.includes(abs.replaceAll("\\", "/")) || result.includes(abs),
				"file URL should target absolute path",
			);
			// Visible text must use ~/... not the expanded home path.
			const visible = result.replace(/\x1b\]8;;.*?\x1b\\/g, "");
			assert.strictEqual(visible, "[Image: ~/.pi/agent/shot.png [image/png] 10x10]");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("leaves bare basenames unchanged and does not hyperlink them", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		try {
			const result = imageFallback("image/png", { widthPx: 1, heightPx: 1 }, "clankolas.png");
			assert.strictEqual(result, "[Image: clankolas.png [image/png] 1x1]");
			assert.ok(!result.includes("\x1b]8;"), "basename must not be hyperlinked");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("omits filename segment when not provided", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		try {
			assert.strictEqual(imageFallback("image/png", { widthPx: 8, heightPx: 6 }), "[Image: [image/png] 8x6]");
		} finally {
			resetCapabilitiesCache();
		}
	});
});

describe("tmux passthrough", () => {
	const passthroughCaps = {
		images: "kitty",
		trueColor: true,
		hyperlinks: true,
		tmuxPassthrough: true,
	} as const;

	it("wraps a sequence in a tmux DCS envelope and doubles embedded escapes", () => {
		const wrapped = wrapTmuxPassthrough("\x1b_Ga=T;AAAA\x1b\\");
		assert.strictEqual(wrapped, "\x1bPtmux;\x1b\x1b_Ga=T;AAAA\x1b\x1b\\\x1b\\");
	});

	it("wraps single-chunk Kitty sequences when tmux passthrough is active", () => {
		setCapabilities({ ...passthroughCaps });
		try {
			const sequence = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 7 });
			assert.ok(sequence.startsWith("\x1bPtmux;\x1b\x1b_Ga=T,f=100,q=2,c=2,r=2,i=7;AAAA"));
			assert.ok(sequence.endsWith("\x1b\x1b\\\x1b\\"));
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("wraps every Kitty chunk in its own passthrough envelope", () => {
		setCapabilities({ ...passthroughCaps });
		try {
			const base64Data = "A".repeat(4096 * 2 + 10);
			const sequence = encodeKitty(base64Data, { columns: 2, rows: 2 });
			const envelopes = sequence.split("\x1bPtmux;").filter((part) => part.length > 0);
			assert.strictEqual(envelopes.length, 3);
			for (const envelope of envelopes) {
				assert.ok(envelope.startsWith("\x1b\x1b_G"));
				assert.ok(envelope.endsWith("\x1b\x1b\\\x1b\\"));
			}
			// The unwrapped payload must reassemble into the plain chunked form.
			resetCapabilitiesCache();
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
			const plain = encodeKitty(base64Data, { columns: 2, rows: 2 });
			const unwrapped = envelopes.map((envelope) => envelope.slice(0, -2).replaceAll("\x1b\x1b", "\x1b")).join("");
			assert.strictEqual(unwrapped, plain);
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("wraps Kitty delete commands when tmux passthrough is active", () => {
		setCapabilities({ ...passthroughCaps });
		try {
			assert.strictEqual(deleteKittyImage(42), "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=42,q=2\x1b\x1b\\\x1b\\");
			assert.strictEqual(deleteAllKittyImages(), "\x1bPtmux;\x1b\x1b_Ga=d,d=A,q=2\x1b\x1b\\\x1b\\");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("encodes virtual placements with U=1 instead of cursor placement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const sequence = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 7, virtual: true });
			assert.ok(sequence.startsWith("\x1b_Ga=T,f=100,q=2,U=1,c=2,r=2,i=7;"));
			assert.ok(!sequence.includes(",C=1"));
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("builds placeholder rows with row/column diacritics and the id in the foreground color", () => {
		const row = buildKittyPlaceholderRow(7, 0, 2);
		const cell = (column: number) =>
			String.fromCodePoint(0x10eeee) + String.fromCodePoint(0x0305) + String.fromCodePoint([0x0305, 0x030d][column]);
		assert.strictEqual(row, `\x1b[38;2;0;0;7m${cell(0)}${cell(1)}\x1b[39m`);
		assert.strictEqual(visibleWidth(row), 2);
	});

	it("adds the id high-byte diacritic for image ids above 24 bits", () => {
		const imageId = 0x02000003;
		const row = buildKittyPlaceholderRow(imageId, 0, 1);
		assert.ok(row.startsWith("\x1b[38;2;0;0;3m"));
		const expectedCell =
			String.fromCodePoint(0x10eeee) +
			String.fromCodePoint(0x0305) +
			String.fromCodePoint(0x0305) +
			String.fromCodePoint(0x030e); // diacritic index 2 carries the high byte
		assert.ok(row.includes(expectedCell));
		assert.strictEqual(visibleWidth(row), 1);
	});

	it("renders placeholder lines when kittyUnicodePlaceholders is active", () => {
		setCapabilities({ ...passthroughCaps, kittyUnicodePlaceholders: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2, imageId: 7 });
			assert.ok(result);
			assert.ok(result.lines);
			assert.strictEqual(result.lines.length, 2);
			assert.strictEqual(result.rows, 2);
			assert.strictEqual(result.imageId, 7);
			// First line carries the wrapped virtual transmission plus placeholders.
			assert.ok(result.lines[0].startsWith("\x1bPtmux;\x1b\x1b_Ga=T,f=100,q=2,U=1,c=2,r=2,i=7;"));
			assert.strictEqual(isImageLine(result.lines[0]), true);
			assert.strictEqual(visibleWidth(result.lines[0]), 2);
			// Subsequent lines are plain placeholder text.
			assert.strictEqual(isImageLine(result.lines[1]), false);
			assert.strictEqual(visibleWidth(result.lines[1]), 2);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("Image component emits placeholder rows instead of empty padding lines", () => {
		setCapabilities({ ...passthroughCaps, kittyUnicodePlaceholders: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const lines = image.render(4);
			assert.strictEqual(lines.length, 2);
			assert.ok(lines[0].startsWith("\x1bPtmux;\x1b\x1b_G"));
			assert.ok(lines[0].includes(`i=${image.getImageId()}`));
			assert.strictEqual(visibleWidth(lines[1]), 2);
			assert.notStrictEqual(lines[1], "");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps wrapped image lines detectable and invisible to width accounting", () => {
		setCapabilities({ ...passthroughCaps });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const lines = image.render(4);
			assert.ok(lines[0].startsWith("\x1bPtmux;\x1b\x1b_G"));
			assert.strictEqual(isImageLine(lines[0]), true);
			assert.strictEqual(visibleWidth(lines[0]), 0);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});

describe("hyperlink", () => {
	it("wraps text in OSC 8 open and close sequences", () => {
		const result = hyperlink("click me", "https://example.com");
		assert.strictEqual(result, "\x1b]8;;https://example.com\x1b\\click me\x1b]8;;\x1b\\");
	});

	it("preserves ANSI styling inside the hyperlink", () => {
		const styled = "\x1b[4m\x1b[34mclick me\x1b[0m";
		const result = hyperlink(styled, "https://example.com");
		assert.ok(result.startsWith("\x1b]8;;https://example.com\x1b\\"));
		assert.ok(result.includes(styled));
		assert.ok(result.endsWith("\x1b]8;;\x1b\\"));
	});

	it("works with empty text", () => {
		const result = hyperlink("", "https://example.com");
		assert.strictEqual(result, "\x1b]8;;https://example.com\x1b\\\x1b]8;;\x1b\\");
	});

	it("works with file:// URIs", () => {
		const result = hyperlink("README.md", "file:///home/user/README.md");
		assert.ok(result.includes("file:///home/user/README.md"));
		assert.ok(result.includes("README.md"));
	});
});

describe("VS Code terminal without TERM_PROGRAM (#2826)", () => {
	// The VS Code markers a VS Code terminal over WSL actually carried in the report: no TERM_PROGRAM,
	// no shell integration.
	const remoteWslVsCode = {
		TERM: "xterm-256color",
		VSCODE_IPC_HOOK_CLI: "/run/user/1000/vscode-ipc-1.sock",
		VSCODE_GIT_IPC_HANDLE: "/run/user/1000/vscode-git-1.sock",
	};

	it("turns hyperlinks on when VS Code's own environment is present and TERM_PROGRAM is empty", () => {
		const caps = withEnv(remoteWslVsCode, () => detectCapabilities());
		assert.strictEqual(caps.hyperlinks, true);
		assert.strictEqual(detectTerminalCapabilities({ ...remoteWslVsCode }, "linux").hyperlinks, true);
	});

	it("does not treat the Git extension's handle alone as the VS Code terminal", () => {
		const gitHandleOnly = { TERM: "xterm-256color", VSCODE_GIT_IPC_HANDLE: "/run/user/1000/vscode-git-1.sock" };
		assert.strictEqual(withEnv(gitHandleOnly, () => detectCapabilities()).hyperlinks, false);
	});

	it("keeps hyperlinks off for a plain xterm-256color terminal with no VS Code environment", () => {
		const caps = withEnv({ TERM: "xterm-256color" }, () => detectCapabilities());
		assert.strictEqual(caps.hyperlinks, false);
		assert.strictEqual(detectTerminalCapabilities({ TERM: "xterm-256color" }, "linux").hyperlinks, false);
	});

	it("lets PI_HYPERLINKS=0 switch them off even in VS Code", () => {
		const caps = withEnv({ ...remoteWslVsCode, PI_HYPERLINKS: "0" }, () => detectCapabilities());
		assert.strictEqual(caps.hyperlinks, false);
	});

	it("lets another terminal that sets TERM_PROGRAM win over the inherited VS Code marker", () => {
		const env = { ...remoteWslVsCode, TERM_PROGRAM: "someterm" };
		assert.strictEqual(withEnv(env, () => detectCapabilities()).hyperlinks, false);
		assert.strictEqual(detectTerminalCapabilities({ ...env }, "linux").hyperlinks, false);
	});

	it("keeps hyperlinks off for screen inside VS Code in both detectors", () => {
		for (const env of [
			{ ...remoteWslVsCode, TERM: "screen-256color" },
			{ ...remoteWslVsCode, TERM: "screen-256color", TERM_PROGRAM: "vscode" },
		]) {
			assert.strictEqual(withEnv(env, () => detectCapabilities()).hyperlinks, false);
			assert.strictEqual(detectTerminalCapabilities({ ...env }, "linux").hyperlinks, false);
		}
	});

	it("lets the JetBrains terminal win over the inherited VS Code marker", () => {
		const env = { ...remoteWslVsCode, TERMINAL_EMULATOR: "JetBrains-JediTerm" };
		assert.strictEqual(withEnv(env, () => detectCapabilities()).hyperlinks, false);
		assert.strictEqual(detectTerminalCapabilities({ ...env }, "linux").hyperlinks, false);
	});

	it("still follows the tmux probe inside VS Code instead of forcing links on", () => {
		const tmuxWithoutHyperlinks = () => "3.4|off|on|1|1|1|xterm-256color|||";
		const caps = detectTerminalCapabilities(
			{ ...remoteWslVsCode, TMUX: "/tmp/tmux-1000/default,1234,0" },
			"linux",
			tmuxWithoutHyperlinks,
		);
		assert.strictEqual(caps.hyperlinks, false);
	});
});

describe("Rex terminal detection", () => {
	it("enables Kitty images, truecolor, and hyperlinks via TERM_PROGRAM=rex", () => {
		const env = { TERM_PROGRAM: "rex", TERM: "xterm-256color" };
		assert.deepStrictEqual(
			withEnv(env, () => detectCapabilities()),
			{
				images: "kitty",
				trueColor: true,
				hyperlinks: true,
			},
		);
		assert.deepStrictEqual(detectTerminalCapabilities(env, "darwin"), {
			images: "kitty",
			trueColor: true,
			hyperlinks: true,
			kittyUnicodePlaceholders: true,
		});
	});

	it("enables Kitty images, truecolor, and hyperlinks via TERM=xterm-rex without TERM_PROGRAM", () => {
		const env = { TERM: "xterm-rex" };
		assert.deepStrictEqual(
			withEnv(env, () => detectCapabilities()),
			{
				images: "kitty",
				trueColor: true,
				hyperlinks: true,
			},
		);
		assert.deepStrictEqual(detectTerminalCapabilities(env, "linux"), {
			images: "kitty",
			trueColor: true,
			hyperlinks: true,
			kittyUnicodePlaceholders: true,
		});
	});

	it("does not detect Rex from inherited REX_SESSION or unrelated TERM substrings", () => {
		for (const env of [
			{ REX_SESSION: "session:123", REX_BLOCK: "block:456", TERM: "xterm-256color" },
			{ TERM: "xterm-terex" },
		]) {
			assert.strictEqual(withEnv(env, () => detectCapabilities()).images, null);
			assert.strictEqual(withEnv(env, () => detectCapabilities()).hyperlinks, false);
			assert.strictEqual(detectTerminalCapabilities(env, "linux").images, null);
			assert.strictEqual(detectTerminalCapabilities(env, "linux").hyperlinks, false);
		}
	});

	it("respects tmux, screen, and explicit capability overrides inside Rex", () => {
		withEnv({ TERM_PROGRAM: "rex", TERM: "screen-256color" }, () => {
			assert.strictEqual(detectCapabilities().images, null);
			assert.strictEqual(detectCapabilities().hyperlinks, false);
		});
		assert.deepStrictEqual(detectTerminalCapabilities({ TERM_PROGRAM: "rex", TERM: "screen-256color" }, "linux"), {
			images: null,
			trueColor: false,
			hyperlinks: false,
		});
		withEnv({ TERM_PROGRAM: "rex", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const off = detectCapabilities(() => true, tmuxPassthroughOff);
			assert.strictEqual(off.images, null);
			assert.strictEqual(off.hyperlinks, true);
			const on = detectCapabilities(
				() => true,
				() => ({ allowPassthrough: "on", clientTermname: "xterm-rex" }),
			);
			assert.strictEqual(on.images, "kitty");
			assert.strictEqual(on.tmuxPassthrough, true);
			assert.strictEqual(on.kittyUnicodePlaceholders, true);
		});
		assert.deepStrictEqual(
			withEnv({ TERM_PROGRAM: "rex", PI_IMAGE_PROTOCOL: "none", PI_HYPERLINKS: "0" }, () => detectCapabilities()),
			{ images: null, trueColor: true, hyperlinks: false },
		);
	});

	it("classifies xterm-rex as placeholder-capable in outerKittyGraphicsMode", () => {
		assert.strictEqual(outerKittyGraphicsMode("xterm-rex"), "placeholder");
		assert.strictEqual(outerKittyGraphicsMode("rex"), "placeholder");
		assert.strictEqual(outerKittyGraphicsMode("xterm-terex"), null);
	});
});
