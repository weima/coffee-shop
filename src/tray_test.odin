package main

import "core:fmt"
import "core:os"
import "core:strings"
import "core:testing"

tray_test_root :: proc(t: ^testing.T, request_id: string, history: string) -> string {
	root, err := os.make_directory_temp("", "cs-tray-", context.allocator)
	if err != nil { testing.fail(t); return "" }
	dir := fmt.aprintf("%s/host/%s", root, request_id)
	if os.make_directory_all(dir) != nil || os.write_entire_file(fmt.aprintf("%s/history.ndjson", dir), history) != nil {
		os.remove_all(root)
		testing.fail(t)
		return ""
	}
	return root
}

@(test)
test_tray_formats_pulled_and_failed_shots :: proc(t: ^testing.T) {
	root := tray_test_root(t, "req-1",
		`{"type":"station_report","request_id":"req-1","shot_id":"a","kind":"pulled","description":"Commit: abc1234\nBranch: feature/a\nTaste passed (exit 0): just test\nChanged paths:\nsrc/a.odin"}`+"\n"+
		`{"type":"station_report","request_id":"req-1","shot_id":"b","kind":"taste_failed","description":"Taste failed"}`+"\n")
	defer os.remove_all(root)
	text, ok := format_tray(root, "req-1", context.allocator)
	defer delete(text)
	testing.expect(t, ok)
	testing.expect(t, strings.contains(text, "## a — pulled"), text)
	testing.expect(t, strings.contains(text, "Commit: abc1234"), text)
	testing.expect(t, strings.contains(text, "Branch: feature/a"), text)
	testing.expect(t, strings.contains(text, "Changed paths: src/a.odin"), text)
	testing.expect(t, strings.contains(text, "## b — taste_failed"), text)
	testing.expect(t, strings.contains(text, "coffee-shop pr req-1 a"), text)
	testing.expect(t, strings.contains(text, "coffee-shop cleanup req-1"), text)
}

@(test)
test_tray_suggests_blend_for_multiple_pulls :: proc(t: ^testing.T) {
	root := tray_test_root(t, "req-2",
		`{"type":"station_report","request_id":"req-2","shot_id":"a","kind":"pulled","description":"Commit: abc1234"}`+"\n"+
		`{"type":"station_report","request_id":"req-2","shot_id":"b","kind":"pulled","description":"Commit: def5678"}`+"\n")
	defer os.remove_all(root)
	text, ok := format_tray(root, "req-2", context.allocator)
	defer delete(text)
	testing.expect(t, ok)
	testing.expect(t, strings.contains(text, `coffee-shop pr req-2 --blend --message "Combine 2 pulled Shots"`), text)
}
