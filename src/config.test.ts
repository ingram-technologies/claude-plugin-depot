import { beforeEach, describe, expect, it } from "vitest";

import { allowedRemote } from "./config.ts";

describe("allowedRemote", () => {
	beforeEach(() => {
		delete process.env.DEPOT_REMOTES;
	});

	it("passes every remote when DEPOT_REMOTES is unset", () => {
		expect(allowedRemote("git@github.com:acme/a.git")).toBe("git@github.com:acme/a.git");
		expect(allowedRemote(null)).toBeUndefined();
	});

	it("matches org, org/repo and host/org for HTTPS and SSH URLs", () => {
		process.env.DEPOT_REMOTES = "acme/, Other/repo-b , gitlab.com/team";
		for (const url of [
			"https://github.com/acme/a",
			"https://token@github.com/Acme/a.git",
			"git@github.com:acme/a.git",
			"ssh://git@github.com:22/acme/a.git",
			"git@github.com:other/repo-b.git",
			"git@gitlab.com:team/x.git",
		]) {
			expect(allowedRemote(url), url).toBe(url);
		}
		for (const url of [
			"git@github.com:notacme/a.git",
			"https://github.com/fork/acme/a",
			"https://github.com/other/repo-c",
			"https://github.com/other/repo-bc",
			"git@github.com:team/x.git",
			"git@acme:other/r.git",
			"ssh://git@acme/other/r",
			"../acme/r",
			"/acme/r",
			"file:///acme/r",
		]) {
			expect(allowedRemote(url), url).toBeUndefined();
		}
	});

	it("uploads nothing when set but empty", () => {
		for (const list of ["", "  ", ",,"]) {
			process.env.DEPOT_REMOTES = list;
			expect(allowedRemote("https://github.com/acme/a"), list).toBeUndefined();
		}
	});
});
