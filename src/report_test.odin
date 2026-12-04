package main

import "core:fmt"
import "core:os"
import "core:strings"
import "core:testing"
import "core:time"

@(test)
test_headless_no_host_no_log :: proc(t: ^testing.T) {
	root, _ := os.make_directory_temp("", "cs-headless-", context.allocator)
	defer delete(root)
	defer os.remove_all(root)
	testing.expect(t, !host_is_running(root))
	// No host: nothing is listed and nothing is invented.
	testing.expect_value(t, print_stations(root, "", false), 1)
	// A leftover unlocked host.lock from an exited host must report not running cleanly.
	host_dir := fmt.tprintf("%s/host", root)
	_ = os.make_directory_all(host_dir)
	_ = os.write_entire_file(fmt.tprintf("%s/%s", host_dir, HOST_LOCK_FILE_NAME), "")
	testing.expect(t, !host_is_running(root))
	// While a host holds host.lock, host_is_running must report true.
	lock_file, acquired := host_acquire_lock(host_dir)
	testing.expect(t, acquired)
	if acquired {
		testing.expect(t, host_is_running(root))
		file_lock_release(lock_file)
		testing.expect(t, !host_is_running(root))
	}
	// A log that does not exist yet has a path but no file.
	path := station_log_path(root, "req-1", "shot-a")
	testing.expect(t, strings.has_suffix(path, "/host/req-1/logs/shot-a.log"))
	testing.expect(t, !os.exists(path))
}

@(test)
test_history_live_stations :: proc(t: ^testing.T) {
	root, _ := os.make_directory_temp("", "cs-headless-", context.temp_allocator)
	defer os.remove_all(root)
	dir := fmt.tprintf("%s/host/req-1", root)
	_ = os.make_directory_all(dir)
	history := `{"type":"dispatch_queued","request_id":"req-1","shot_id":"queued"}
{"type":"dispatch_dequeued","request_id":"req-1","shot_id":"starting"}
{"type":"session_started","request_id":"req-1","shot_id":"active","pane_id":"p"}
{"type":"session_started","request_id":"req-1","shot_id":"a","pane_id":"p"}
{"type":"session_started","request_id":"req-1","shot_id":"b"}
{"type":"session_started","request_id":"req-1","shot_id":"stale"}
{"type":"session_started","request_id":"req-1","shot_id":"live"}
{"type":"session_started","request_id":"req-1","shot_id":"cancelling"}
{"type":"station_report","request_id":"req-1","shot_id":"active","kind":"turn_done"}
{"type":"stale_warning","request_id":"req-1","shot_id":"stale","reason":"10 minutes without progress"}
{"type":"station_update","request_id":"req-1","shot_id":"stale","kind":"running"}
{"type":"station_update","request_id":"req-1","shot_id":"live","kind":"running"}
{"type":"cancelled","request_id":"req-1","shot_id":"cancelling"}
{"type":"station_update","request_id":"req-1","shot_id":"cancelling","kind":"running"}
{"type":"station_report","request_id":"req-1","shot_id":"a","kind":"needs_input"}
{"type":"station_report","request_id":"req-1","shot_id":"b","kind":"agent_exited"}
`
	_ = os.write_entire_file(fmt.tprintf("%s/history.ndjson", dir), history)
	live := history_live_stations(root, "req-1")
	testing.expect_value(t, len(live), 7)
	testing.expect_value(t, live[0].shot_id, "queued")
	testing.expect_value(t, live[0].phase, "queued")
	testing.expect_value(t, live[1].shot_id, "starting")
	testing.expect_value(t, live[1].phase, "starting")
	testing.expect_value(t, live[2].shot_id, "active")
	testing.expect_value(t, live[2].phase, "waiting_for_reply")
	testing.expect_value(t, live[3].shot_id, "a")
	testing.expect_value(t, live[3].phase, "needs_input")
	testing.expect_value(t, live[4].shot_id, "stale")
	testing.expect_value(t, live[4].phase, "stale")
	testing.expect_value(t, live[5].shot_id, "live")
	testing.expect_value(t, live[5].phase, "active")
	testing.expect_value(t, live[6].shot_id, "cancelling")
	testing.expect_value(t, live[6].phase, "cancelling")
}

@(test)
test_log_excerpt_and_reply_line :: proc(t: ^testing.T) {
	excerpt, total := log_excerpt("a\nb\nc\n", 2)
	testing.expect_value(t, excerpt, "b\nc")
	testing.expect_value(t, total, 3)
	full, _ := log_excerpt("a\nb\n", 0)
	testing.expect_value(t, full, "a\nb\n")
	line, err := reply_request_line("req-1", "shot-a", "  hi \"x\"  ")
	testing.expect_value(t, err, "")
	testing.expect_value(t, line, `{"type":"reply","request_id":"req-1","shot_id":"shot-a","message":"hi \"x\""}`)
	_, bad := reply_request_line("req-1", "shot-a", "two\nlines")
	testing.expect(t, bad != "")
	_, bad_id := reply_request_line("../x", "s", "hi")
	testing.expect(t, bad_id != "")
}
