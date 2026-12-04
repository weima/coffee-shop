//go:build unix

package host

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weima/coffee-shop/go/internal/state"
)

func TestBlendRealGitCombinesTwoPulls(t *testing.T) {
	bin := buildBlendTestCLI(t)
	stateDir := shortRoot(t)
	t.Setenv("CS_STATE_DIR", stateDir)
	repo, base, first, second := blendTestRepo(t, false)

	out, stop, send := runBlendTestHost(t, bin, stateDir)
	defer stop()
	requestID, branch := "blend-real", "blend-result"
	request := fmt.Sprintf(`{"type":"blend","request_id":%q,"repo":%q,"base":%q,"commits":[%q,%q],"branch":%q,"message":%q}`,
		requestID, repo, base, first, second, branch, "Combine two Pulls")
	send(request)
	waitForBlendEvent(t, out, `"type":"blended","request_id":"`+requestID+`"`)

	history, err := os.ReadFile(state.HistoryPath(stateDir, requestID))
	if err != nil {
		t.Fatalf("read history: %v", err)
	}
	if !strings.Contains(string(history), `"type":"blended"`) {
		t.Fatalf("blended event missing from history:\n%s", history)
	}
	if got := gitBlend(t, repo, "rev-list", "--count", base+".."+branch); got != "1" {
		t.Fatalf("target branch has %s commits on top of base, want 1", got)
	}
	if got := gitBlend(t, repo, "show", "-s", "--format=%s", branch); got != "Combine two Pulls" {
		t.Fatalf("target commit message = %q", got)
	}
	for path, want := range map[string]string{"a.txt": "from pull a", "b.txt": "from pull b"} {
		if got := gitBlend(t, repo, "show", branch+":"+path); got != want {
			t.Errorf("%s = %q, want %q", path, got, want)
		}
	}
	assertNoBlendWorktree(t, repo)
}

func TestBlendRealGitConflictRollsBackCleanly(t *testing.T) {
	bin := buildBlendTestCLI(t)
	stateDir := shortRoot(t)
	t.Setenv("CS_STATE_DIR", stateDir)
	repo, base, first, second := blendTestRepo(t, true)

	out, stop, send := runBlendTestHost(t, bin, stateDir)
	defer stop()
	requestID, branch := "blend-conflict", "blend-conflict-result"
	request := fmt.Sprintf(`{"type":"blend","request_id":%q,"repo":%q,"base":%q,"commits":[%q,%q],"branch":%q,"message":%q}`,
		requestID, repo, base, first, second, branch, "Should not be committed")
	send(request)
	waitForBlendEvent(t, out, `"type":"blend_failed","request_id":"`+requestID+`"`)

	history, err := os.ReadFile(state.HistoryPath(stateDir, requestID))
	if err != nil {
		t.Fatalf("read history: %v", err)
	}
	if !strings.Contains(string(history), `"type":"blend_failed"`) {
		t.Fatalf("blend_failed event missing from history:\n%s", history)
	}
	if err := exec.Command("git", "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch).Run(); err == nil {
		t.Fatalf("target branch %q exists after failed blend", branch)
	}
	assertNoBlendWorktree(t, repo)
}

func buildBlendTestCLI(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("odin"); err != nil {
		t.Skip("odin is not on PATH")
	}
	root, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve repository root: %v", err)
	}
	bin := filepath.Join(t.TempDir(), "coffee-shop")
	cmd := exec.Command("odin", "build", filepath.Join(root, "src"), "-out:"+bin)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build Odin CLI: %v\n%s", err, output)
	}
	return bin
}

func blendTestRepo(t *testing.T, conflict bool) (repo, base, first, second string) {
	t.Helper()
	repo = t.TempDir()
	gitBlend(t, repo, "init", "-q")
	gitBlend(t, repo, "config", "user.name", "Blend Integration")
	gitBlend(t, repo, "config", "user.email", "blend@example.test")
	initial := "base line\n"
	if conflict {
		writeBlendFile(t, repo, "shared.txt", initial)
	} else {
		writeBlendFile(t, repo, "base.txt", initial)
	}
	gitBlend(t, repo, "add", ".")
	gitBlend(t, repo, "commit", "-q", "-m", "base")
	base = gitBlend(t, repo, "rev-parse", "HEAD")

	gitBlend(t, repo, "switch", "-q", "-c", "pull-a", base)
	if conflict {
		writeBlendFile(t, repo, "shared.txt", "from pull a\n")
	} else {
		writeBlendFile(t, repo, "a.txt", "from pull a\n")
	}
	gitBlend(t, repo, "add", ".")
	gitBlend(t, repo, "commit", "-q", "-m", "pull a")
	first = gitBlend(t, repo, "rev-parse", "HEAD")

	gitBlend(t, repo, "switch", "-q", "-c", "pull-b", base)
	if conflict {
		writeBlendFile(t, repo, "shared.txt", "from pull b\n")
	} else {
		writeBlendFile(t, repo, "b.txt", "from pull b\n")
	}
	gitBlend(t, repo, "add", ".")
	gitBlend(t, repo, "commit", "-q", "-m", "pull b")
	second = gitBlend(t, repo, "rev-parse", "HEAD")
	return
}

func runBlendTestHost(t *testing.T, bin, stateDir string) (out *syncBuilder, stop func(), send func(string)) {
	t.Helper()
	reader, writer := io.Pipe()
	out = &syncBuilder{}
	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		done <- Run(ctx, Options{In: reader, Out: out, StateRoot: stateDir, CLI: []string{bin}})
	}()
	waitForBlendEvent(t, out, `"type":"ready"`)
	stopped := false
	stop = func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		_ = writer.Close()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("host run: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Error("host did not stop")
		}
	}
	send = func(line string) {
		t.Helper()
		if _, err := fmt.Fprintln(writer, line); err != nil {
			t.Fatalf("send blend request: %v", err)
		}
	}
	return
}

func waitForBlendEvent(t *testing.T, out *syncBuilder, want string) {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(out.String(), want) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("never saw %q in host output:\n%s", want, out.String())
}

func assertNoBlendWorktree(t *testing.T, repo string) {
	t.Helper()
	list := gitBlend(t, repo, "worktree", "list", "--porcelain")
	count := strings.Count(list, "worktree ")
	if count != 1 {
		t.Fatalf("git has %d worktrees, want only the repository:\n%s", count, list)
	}
}

func writeBlendFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
}

func gitBlend(t *testing.T, repo string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}
