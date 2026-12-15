// Copyright 2023-2025 Lightpanda (Selecy SAS)
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// downloadImage is a small, deterministic PNG served as a file download
// (Content-Disposition: attachment) by the /download/image endpoint. It is
// encoded once so every request returns byte-identical content, letting the
// end-to-end test compare the on-disk download against a plain GET of the body.
var downloadImage = mustPNG()

func mustPNG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x * 32), G: uint8(y * 32), B: 0x80, A: 0xff})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

const (
	exitOK   = 0
	exitFail = 1
)

// main starts interruptable context and runs the program.
func main() {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	err := run(ctx, os.Args, os.Stdout, os.Stderr)
	if err != nil {
		fmt.Fprintln(os.Stderr, err.Error())
		os.Exit(exitFail)
	}

	os.Exit(exitOK)
}

const (
	httpAddrDefault = "127.0.0.1:1234"
	httpDirDefault  = "public"
)

func run(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	// declare runtime flag parameters.
	flags := flag.NewFlagSet(args[0], flag.ExitOnError)
	flags.SetOutput(stderr)

	var (
		verbose  = flags.Bool("verbose", false, "enable debug log level")
		httpAddr = flags.String("http-addr", env("RUNNER_HTTP_ADDRESS", httpAddrDefault), "http server address")
		httpDir  = flags.String("http-dir", env("RUNNER_HTTP_DIR", httpDirDefault), "http dir to expose")
		httpWait = flags.Int("http-wait", envInt("RUNNER_HTTP_WAIT", 0), "per-response delay in ms")
		serve    = flags.Bool("serve", false, "only run the http servers, skip the integration tests")
	)

	// usage func declaration.
	bin := args[0]
	flags.Usage = func() {
		fmt.Fprintf(stderr, "usage: %s\n", bin)
		fmt.Fprintf(stderr, "end to end tests\n")
		fmt.Fprintf(stderr, "\nCommand line options:\n")
		flags.PrintDefaults()
		fmt.Fprintf(stderr, "\nEnvironment vars:\n")
		fmt.Fprintf(stderr, "\tRUNNER_HTTP_ADDRESS\tdefault %s\n", httpAddrDefault)
		fmt.Fprintf(stderr, "\tRUNNER_HTTP_DIR\tdefault %s\n", httpDirDefault)
		fmt.Fprintf(stderr, "\tRUNNER_HTTP_WAIT\tdefault 0 (ms)\n")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}

	if *verbose {
		slog.SetLogLoggerLevel(slog.LevelDebug)
	}

	args = flags.Args()
	if len(args) != 0 {
		return errors.New("too much arguments")
	}

	wait := time.Duration(*httpWait) * time.Millisecond

	// In serve-only mode, just run the http servers and block.
	if *serve {
		return runhttp(ctx, *httpAddr, *httpDir, wait)
	}

	// Start the http server in its own goroutine.
	go func() {
		if err := runhttp(ctx, *httpAddr, *httpDir, wait); err != nil {
			slog.Error("http server", slog.String("err", err.Error()))
		}
	}()

	// Run end to end tests.
	fails := 0
	for _, t := range []Test{
		{Bin: "node", Args: []string{"puppeteer/basic.js"}},
		{Bin: "node", Args: []string{"puppeteer/cdp.js"}, Env: []string{"RUNS=10"}},
		{Bin: "node", Args: []string{"puppeteer/dump.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"puppeteer/links.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"puppeteer/click.js"}},
		{Bin: "node", Args: []string{"puppeteer/mouse_buttons.js"}},
		{Bin: "node", Args: []string{"puppeteer/wait_for_network.js"}},
		{Bin: "node", Args: []string{"puppeteer/dynamic_scripts.js"}},
		{Bin: "node", Args: []string{"puppeteer/location_write.js"}},
		{Bin: "node", Args: []string{"puppeteer/form.js"}},
		{Bin: "node", Args: []string{"puppeteer/form_file.js"}},
		{Bin: "node", Args: []string{"puppeteer/editing.js"}},
		{Bin: "node", Args: []string{"puppeteer/keyboard_keycode.js"}},
		{Bin: "node", Args: []string{"puppeteer/replace_children.js"}},
		{Bin: "node", Args: []string{"puppeteer/pointer_events.js"}},
		{Bin: "node", Args: []string{"puppeteer/pointer_capture.js"}},
		{Bin: "node", Args: []string{"puppeteer/payment_request.js"}},
		{Bin: "node", Args: []string{"puppeteer/custom_element_defined.js"}},
		{Bin: "node", Args: []string{"puppeteer/pseudo_element.js"}},
		{Bin: "node", Args: []string{"puppeteer/ax_aria_states.js"}},
		{Bin: "node", Args: []string{"puppeteer/ax_heading_level.js"}},
		{Bin: "node", Args: []string{"puppeteer/ax_role_tokens.js"}},
		{Bin: "node", Args: []string{"puppeteer/large_stylesheet.js"}},
		{Bin: "node", Args: []string{"puppeteer/post_data.js"}},
		{Bin: "node", Args: []string{"puppeteer/referrer.js"}},
		{Bin: "node", Args: []string{"puppeteer/download.js"}},
		{Bin: "node", Args: []string{"puppeteer/download_file_path.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies.js"}},
		{Bin: "node", Args: []string{"puppeteer/multi.js"}},
		{Bin: "node", Args: []string{"puppeteer/frame.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies-xhr.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies-redirect-local.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies-samesite.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies-invalid.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies-delete.js"}},
		{Bin: "node", Args: []string{"puppeteer/cookies-prefix.js"}},
		{Bin: "node", Args: []string{"puppeteer/request_interception.js"}},
		{Bin: "node", Args: []string{"puppeteer/request_interception_cache.js"}},
		{Bin: "node", Args: []string{"puppeteer/request_interception_redirect.js"}},
		{Bin: "node", Args: []string{"puppeteer/request_interception_patterns.js"}},
		{Bin: "node", Args: []string{"puppeteer/request_interception_response.js"}},
		{Bin: "node", Args: []string{"puppeteer/cdp_session_redirect.js"}},
		{Bin: "node", Args: []string{"puppeteer/authenticate.js"}},
		{Bin: "node", Args: []string{"puppeteer/ri_authenticate.js"}},
		{Bin: "node", Args: []string{"puppeteer/ua.js"}},
		{Bin: "node", Args: []string{"puppeteer/ua-ri.js"}},
		{Bin: "node", Args: []string{"puppeteer/ua-extra-headers.js"}},
		{Bin: "node", Args: []string{"puppeteer/pending-page.js"}},
		{Bin: "node", Args: []string{"puppeteer/console-log.js"}},
		{Bin: "node", Args: []string{"puppeteer/magic8ball.js"}, Env: []string{"RUNS=5"}},
		{Bin: "node", Args: []string{"puppeteer/webmcp.js"}},
		{Bin: "node", Args: []string{"puppeteer/webmcp_raw.js"}},
		{Bin: "node", Args: []string{"puppeteer/webmcp_spec.js"}},
		{Bin: "node", Args: []string{"puppeteer/markdown.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"puppeteer/lp-configure-loading.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"puppeteer/lp-configure-obey-robots.js"}, Env: []string{"URL=http://127.0.0.1:1234"}},
		{Bin: "node", Args: []string{"puppeteer/blocked-url-redirect.js"}, Env: []string{"URL=http://127.0.0.1:1234"}},
		{Bin: "node", Args: []string{"puppeteer/default_page.js"}},
		{Bin: "node", Args: []string{"puppeteer/debugger.js"}},
		{Bin: "node", Args: []string{"puppeteer/multi_targets.js"}},
		{Bin: "node", Args: []string{"playwright/connect.js"}},
		{Bin: "node", Args: []string{"playwright/cdp.js"}, Env: []string{"RUNS=2"}},
		{Bin: "node", Args: []string{"playwright/dump.js"}},
		{Bin: "node", Args: []string{"playwright/links.js"}, Env: []string{"BASE_URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"playwright/click.js"}},
		{Bin: "node", Args: []string{"playwright/mouse_buttons.js"}},
		{Bin: "node", Args: []string{"playwright/keyboard_keycode.js"}},
		{Bin: "node", Args: []string{"playwright/replace_children.js"}},
		{Bin: "node", Args: []string{"playwright/pointer_events.js"}},
		{Bin: "node", Args: []string{"playwright/pointer_capture.js"}},
		{Bin: "node", Args: []string{"playwright/payment_request.js"}},
		{Bin: "node", Args: []string{"playwright/webmcp_spec.js"}},
		{Bin: "node", Args: []string{"playwright/custom_element_defined.js"}},
		{Bin: "node", Args: []string{"playwright/ax_heading_level.js"}},
		{Bin: "node", Args: []string{"playwright/ax_role_tokens.js"}},
		{Bin: "node", Args: []string{"playwright/download.js"}},
		{Bin: "node", Args: []string{"playwright/request_interception.js"}},
		{Bin: "node", Args: []string{"playwright/request_interception_cache.js"}},
		{Bin: "node", Args: []string{"playwright/request_interception_redirect.js"}},
		{Bin: "node", Args: []string{"playwright/request_interception_response.js"}},
		{Bin: "node", Args: []string{"playwright/post_data.js"}},
		{Bin: "node", Args: []string{"playwright/referrer.js"}},
		{Bin: "node", Args: []string{"playwright/default_page.js"}},
		{Bin: "node", Args: []string{"playwright/contenteditable.js"}},
		{Bin: "node", Args: []string{"cdp/blank_lifecycle.js"}},
		{Bin: "node", Args: []string{"playwright/session_id.js"}},
		{Bin: "node", Args: []string{"playwright/debugger.js"}},
		{Bin: "node", Args: []string{"playwright/multi_targets.js"}},
		{Bin: "node", Args: []string{"playwright/popup.js"}},
		{Bin: "node", Args: []string{"puppeteer/bidi/dump.js"}},
		{Bin: "node", Args: []string{"puppeteer/bidi/content.js"}, Env: []string{"RUNS=10"}},
		{Bin: "node", Args: []string{"puppeteer/bidi/click.js"}},
		{Bin: "node", Args: []string{"puppeteer/bidi/magic8ball.js"}, Env: []string{"RUNS=5"}},
		{Bin: "node", Args: []string{"puppeteer/bidi/lp-dump.js"}},
		{Bin: "node", Args: []string{"puppeteer/bidi/intercept.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-disable.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-vary.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-no-store.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-revalidation-etag.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-revalidation-last-modified.js"}},
		{Bin: "node", Args: []string{"puppeteer/request_interception_response_revalidate.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-redirect.js"}},
		{Bin: "node", Args: []string{"puppeteer/cache-redirect-stale.js"}},
		{Bin: "go", Args: []string{"run", "fetch/main.go", "test"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "links/main.go", "http://127.0.0.1:1234/campfire-commerce/"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "click/main.go", "http://127.0.0.1:1234/"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "input/main.go", "http://127.0.0.1:1234/form/get.html"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "ri/main.go", "http://127.0.0.1:1234/campfire-commerce/"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "ri_redirect/main.go", "http://127.0.0.1:1234"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "fromnode/main.go", "http://127.0.0.1:1234/campfire-commerce/"}, Dir: "chromedp"},
		// TODO using --pool=10 blocks the CI which timeout. We need to understand and fix the issue.
		{Bin: "go", Args: []string{"run", "crawler/main.go", "--limit=100", "--pool=1", "http://127.0.0.1:1234/amiibo/"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "mconns/main.go", "http://127.0.0.1:1234/"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "multitargets/main.go", "http://127.0.0.1:1234"}, Dir: "chromedp"},
		{Bin: "go", Args: []string{"run", "dump/main.go", "http://127.0.0.1:1234/campfire-commerce/"}, Dir: "rod"},
		{Bin: "go", Args: []string{"run", "title/main.go", "http://127.0.0.1:1234/campfire-commerce/"}, Dir: "rod"},

		// add fetch + tls mostly for proxy
		{Bin: "node", Args: []string{"puppeteer/dump.js"}, Env: []string{"URL=https://demo-browser.lightpanda.io/campfire-commerce/"}},
		{Bin: "go", Args: []string{"run", "fetch/main.go", "https://demo-browser.lightpanda.io/campfire-commerce/"}, Dir: "chromedp"},
		{Bin: "node", Args: []string{"selenium/bidi/demo.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"selenium/bidi/cdp.js"}, Env: []string{"RUNS=2"}},
		{Bin: "node", Args: []string{"selenium/bidi/lp-dump.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"selenium/bidi/intercept.js"}},
		// the same two over the HTTP session, with no websocket at all
		{Bin: "node", Args: []string{"selenium/http/demo.js"}, Env: []string{"URL=http://127.0.0.1:1234/campfire-commerce/"}},
		{Bin: "node", Args: []string{"selenium/http/mouse_buttons.js"}},
		{Bin: "node", Args: []string{"selenium/http/cdp.js"}, Env: []string{"RUNS=2"}},
		{Bin: "node", Args: []string{"selenium/http/form.js"}},
		{Bin: "node", Args: []string{"selenium/http/click.js"}},

		{Bin: "node", Args: []string{"agent-browser/axtree.js"}},
	} {
		if *verbose {
			t.Stderr = stderr
			t.Stdout = stdout
			fmt.Fprintf(stdout, "=== \t%s\n", t)
		}

		start := time.Now()
		if err := runtest(ctx, t, stderr); err != nil {
			fmt.Fprintf(stdout, "=== ERR\t%s: %v\n", t, err)
			fails++
			continue
		}

		fmt.Fprintf(stdout, "=== OK\t%v\t%s\n", time.Since(start), t)
	}

	if fails > 0 {
		return fmt.Errorf("%d failures", fails)
	}
	return nil
}

type Test struct {
	Bin    string
	Args   []string
	Env    []string // key=value
	Dir    string
	Stdout io.Writer
	Stderr io.Writer
}

func (t Test) String() string {
	name := t.Bin
	if t.Dir != "" {
		name = "cd " + t.Dir + "; " + name
	}
	return name + " " + strings.Join(t.Args, " ")
}

// testTimeout bounds a single test. A test that never finishes must show up
// as an ERR with its output, not as the job timing out with no trace.
const testTimeout = 3 * time.Minute

func runtest(ctx context.Context, t Test, stderr io.Writer) error {
	ctx, cancel := context.WithTimeout(ctx, testTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, t.Bin, t.Args...)

	cmd.Env = t.Env
	cmd.Dir = t.Dir

	// Without a verbose writer, keep the output and replay it on failure.
	var out bytes.Buffer
	cmd.Stdout = t.Stdout
	cmd.Stderr = t.Stderr
	if cmd.Stdout == nil {
		cmd.Stdout = &out
	}
	if cmd.Stderr == nil {
		cmd.Stderr = &out
	}

	// `go run` execs the test binary as a child, which would keep our pipes
	// open after the parent is killed: put the test in its own process group
	// and kill the whole group on timeout.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 5 * time.Second

	err := cmd.Run()
	if err == nil {
		return nil
	}

	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		err = fmt.Errorf("timeout after %v", testTimeout)
	}
	if out.Len() > 0 {
		fmt.Fprintf(stderr, "--- output: %s\n%s--- end\n", t, out.Bytes())
	}

	return fmt.Errorf("run: %w", err)
}

// runhttp starts the default and broken-robots servers on consecutive ports
// starting at addr (default on basePort, broken-robots on basePort+1).
// Returns when ctx is canceled or any server errors.
func runhttp(ctx context.Context, addr, dir string, wait time.Duration) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid address %q: %w", addr, err)
	}
	basePort, err := strconv.Atoi(portStr)
	if err != nil {
		return fmt.Errorf("invalid port in %q: %w", addr, err)
	}

	def := DefaultServer{
		next: http.FileServer(http.Dir(dir)),
		wait: wait,
	}
	handlers := []http.Handler{
		def,
		BrokenRobotsServer{DefaultServer: def},
		&CacheServer{},
	}

	fmt.Fprintf(os.Stderr, "expose dir: %q\n", dir)

	errCh := make(chan error, len(handlers))
	for i, h := range handlers {
		listenAddr := net.JoinHostPort(host, strconv.Itoa(basePort+i))
		srv := &http.Server{
			Addr:    listenAddr,
			Handler: h,
			BaseContext: func(net.Listener) context.Context {
				return ctx
			},
		}
		fmt.Fprintf(os.Stderr, "listen %T on %q\n", h, listenAddr)

		go func(srv *http.Server) {
			<-ctx.Done()
			if err := srv.Shutdown(context.Background()); err != nil && !errors.Is(err, context.Canceled) {
				slog.Error("http server shutdown",
					slog.String("addr", srv.Addr),
					slog.String("err", err.Error()))
			}
		}(srv)

		go func(srv *http.Server) {
			if err := srv.ListenAndServe(); err != http.ErrServerClosed {
				errCh <- fmt.Errorf("http server %s: %w", srv.Addr, err)
				return
			}
			errCh <- nil
		}(srv)
	}

	return <-errCh
}

type DefaultServer struct {
	next http.Handler
	wait time.Duration
}

func (s DefaultServer) ServeHTTP(res http.ResponseWriter, req *http.Request) {
	if s.wait > 0 {
		time.Sleep(s.wait)
	}

	if strings.HasPrefix(req.URL.Path, "/caching/") {
		res.Header().Set("Cache-Control", "public, max-age=30000")
	}

	switch req.URL.Path {
	case "/auth":
		user, pass, ok := req.BasicAuth()
		if !ok || user != "lpd" || pass != "lpd" {
			res.Header().Set("WWW-Authenticate", `Basic realm="Lightpanda"`)
			http.Error(res, "Unauthorized", http.StatusUnauthorized)
			return
		}

		res.Header().Add("Content-Type", "text/html")
		res.Write([]byte("<html><body>Hello</body></html>"))
	case "/cookies/set":
		http.SetCookie(res, &http.Cookie{
			Name:  "lightpanda",
			Value: "browser",
		})
	case "/cookies/redirect":
		http.SetCookie(res, &http.Cookie{
			Name:  "redirect",
			Value: "cookie",
		})
		http.Redirect(res, req, "/cookies/get", http.StatusFound)
	case "/cookies/samesite/set":
		// One cookie per SameSite mode, so a cross-site request to
		// /cookies/get shows which ones the browser lets through. The first
		// carries no SameSite attribute at all: Lax by default, which is what
		// the "Lax-allowing-unsafe" exception (RFC 6265bis 5.6.7.2) applies to.
		// Path=/ so they cover /cookies/get, the default would be this dir.
		http.SetCookie(res, &http.Cookie{
			Name:  "default",
			Value: "1",
			Path:  "/",
		})
		http.SetCookie(res, &http.Cookie{
			Name:     "lax",
			Value:    "2",
			Path:     "/",
			SameSite: http.SameSiteLaxMode,
		})
		http.SetCookie(res, &http.Cookie{
			Name:     "strict",
			Value:    "3",
			Path:     "/",
			SameSite: http.SameSiteStrictMode,
		})
	case "/cookies/get":
		enc := json.NewEncoder(res)
		if err := enc.Encode(req.Cookies()); err != nil {
			fmt.Fprintf(os.Stderr, "encode json: %v", err)
			res.WriteHeader(500)
		}
		res.Header().Set("Content-Type", "application/json")
	case "/form/submit":
		defer req.Body.Close()
		body, err := io.ReadAll(req.Body)
		if err != nil {
			panic(err)
		}

		res.Header().Add("Content-Type", "text/html")
		res.Write([]byte("<html><ul><li id=method>"))
		res.Write([]byte(req.Method))
		res.Write([]byte("<li id=body>"))
		res.Write(body)
		res.Write([]byte("<li id=query>"))
		res.Write([]byte(req.URL.RawQuery))
		res.Write([]byte("</ul>"))
	case "/form/upload":
		f, h, err := req.FormFile("file")
		if err != nil {
			fmt.Fprintf(os.Stderr, "form decode: %v", err)
			res.WriteHeader(500)
			return
		}
		f.Close()

		res.Header().Add("Content-Type", "text/html")
		res.Write([]byte("<html><body><p id=res>"))
		fmt.Fprintf(res, "received: %s (%d)", h.Filename, h.Size)
		res.Write([]byte("</p></body></html>"))

	case "/download/image":
		// A file download: Content-Disposition: attachment drives the
		// Browser.setDownloadBehavior path (lightpanda issue #2701). The body is
		// a small binary PNG so we exercise the stream-to-disk path, not HTML.
		res.Header().Set("Content-Type", "image/png")
		res.Header().Set("Content-Disposition", `attachment; filename="lightpanda.png"`)
		res.Header().Set("Content-Length", strconv.Itoa(len(downloadImage)))
		res.Write(downloadImage)

	case "/xhr/get", "/xhr/post":
		// A page whose only network activity is one XMLHttpRequest to the
		// echo endpoint of the same name, with the reply shown in #response.
		// Local stand-in for httpbin.io/xhr/{get,post}.
		method := strings.ToUpper(strings.TrimPrefix(req.URL.Path, "/xhr/"))
		res.Header().Add("Content-Type", "text/html")
		fmt.Fprintf(res, `<!DOCTYPE html><html><body><pre id="response"></pre><script>
const xhr = new XMLHttpRequest();
xhr.onload = function () {
  if (xhr.status >= 200 && xhr.status < 300) {
    document.getElementById('response').textContent = xhr.responseText;
  } else {
    console.log('The request failed!');
  }
};
xhr.onerror = function () { console.log('There was an error!'); };
xhr.open('%s', '/%s');
xhr.send();
</script></body></html>`, method, strings.ToLower(method))

	case "/get", "/post":
		// Echo the request as JSON in httpbin's shape: url, method, headers
		// (one string per header) and the decoded form fields.
		defer req.Body.Close()
		if err := req.ParseForm(); err != nil {
			http.Error(res, err.Error(), http.StatusBadRequest)
			return
		}
		headers := make(map[string]string, len(req.Header))
		for name, values := range req.Header {
			headers[name] = strings.Join(values, ", ")
		}
		form := make(map[string]string, len(req.PostForm))
		for name, values := range req.PostForm {
			form[name] = strings.Join(values, ", ")
		}
		res.Header().Set("Content-Type", "application/json")
		enc := json.NewEncoder(res)
		err := enc.Encode(map[string]any{
			"url":     "http://" + req.Host + req.URL.RequestURI(),
			"method":  req.Method,
			"headers": headers,
			"form":    form,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "encode json: %v", err)
		}

	case "/net/close":
		// Drop the connection without a response: a network failure that
		// looks the same through a proxy, unlike a refused connection, which
		// a proxy answers with a 502.
		hj, ok := res.(http.Hijacker)
		if !ok {
			http.Error(res, "hijack unsupported", http.StatusInternalServerError)
			return
		}
		conn, _, err := hj.Hijack()
		if err != nil {
			fmt.Fprintf(os.Stderr, "hijack: %v", err)
			return
		}
		conn.Close()
	case "/redirect/to":
		// Generic 302 to the ?to= target. Every gate (robots.txt, the url
		// blocklist, the per-host throttle) has to be re-applied to the
		// target of a redirect, not just to the URL we were asked for.
		http.Redirect(res, req, req.URL.Query().Get("to"), http.StatusFound)
	case "/redirect/headers":
		// Echo the interception probe header into the Location query string
		// so the client can verify the header reached this hop, then check
		// /get/headers to verify it was not re-applied after the redirect.
		http.Redirect(res, req, "/get/headers?probe="+url.QueryEscape(req.Header.Get("X-Lightpanda-Probe")), http.StatusFound)
	case "/get/headers":
		enc := json.NewEncoder(res)
		if err := enc.Encode(req.Header); err != nil {
			fmt.Fprintf(os.Stderr, "encode json: %v", err)
			res.WriteHeader(500)
		}
		res.Header().Set("Content-Type", "application/json")
	case "/large_stylesheet.css":
		// Over 2 MiB, with the rule under test last.
		res.Header().Set("Content-Type", "text/css")
		pad := []byte(".pad { color: #abcdef; }\n")
		for n := 0; n < 5*1024*1024/2; n += len(pad) {
			res.Write(pad)
		}
		res.Write([]byte(".dropdown-menu { display: none; }\n"))
	default:
		s.next.ServeHTTP(res, req)
	}
}

// BrokenRobotsServer behaves like DefaultServer, but always returns 500 for /robots.txt
type BrokenRobotsServer struct {
	DefaultServer
}

func (s BrokenRobotsServer) ServeHTTP(res http.ResponseWriter, req *http.Request) {
	if req.URL.Path == "/robots.txt" {
		http.Error(res, "Internal Server Error", http.StatusInternalServerError)
		return
	}
	s.DefaultServer.ServeHTTP(res, req)
}

type CacheServer struct {
	count atomic.Int64
}

func lmForVersion(v int64) string {
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	return base.Add(time.Duration(v) * 24 * time.Hour).Format(http.TimeFormat)
}

func (s *CacheServer) ServeHTTP(res http.ResponseWriter, req *http.Request) {
	path := req.URL.Path

	switch {
	case path == "/vary/index.html":
		res.Write([]byte("<!DOCTYPE html><script src='script.js'></script>"))
	case path == "/vary/script.js":
		req.URL.Path = path[len("/vary"):]
		res.Header().Set("Cache-Control", "max-age=3600")
		res.Header().Set("Vary", "X-Internal-Header")
		res.Header().Set("Content-Type", "text/html")
		res.Write([]byte("var x;"))

	case path == "/revalidate/bump":
		s.count.Add(1)
		res.WriteHeader(http.StatusOK)

	case path == "/revalidate-etag/index.html":
		res.Write([]byte("<!DOCTYPE html><script src='script.js'></script>"))

	case path == "/revalidate-etag/script.js":
		current := s.count.Load()
		etag := fmt.Sprintf(`"etag-v%d"`, current)

		if req.Header.Get("If-None-Match") == etag {
			res.WriteHeader(http.StatusNotModified)
			return
		}

		res.Header().Set("Cache-Control", "max-age=1")
		res.Header().Set("ETag", etag)
		res.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(res, "document.writeln('version: %d')", current)

	case path == "/revalidate-lm/index.html":
		res.Write([]byte("<!DOCTYPE html><script src='script.js'></script>"))

	case path == "/revalidate-lm/script.js":
		current := s.count.Load()
		lastModified := lmForVersion(current)

		if ims := req.Header.Get("If-Modified-Since"); ims != "" {
			if t, err := time.Parse(http.TimeFormat, ims); err == nil {
				lm, _ := time.Parse(http.TimeFormat, lastModified)
				if !lm.After(t) {
					res.Header().Set("Cache-Control", "max-age=1")
					res.WriteHeader(http.StatusNotModified)
					return
				}
			}
		}

		res.Header().Set("Cache-Control", "max-age=1")
		res.Header().Set("Last-Modified", lastModified)
		res.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(res, "document.writeln('version: %d')", current)

	case path == "/redirect/to":
		// Generic 302 to the ?to= target, same as DefaultServer's.
		http.Redirect(res, req, req.URL.Query().Get("to"), http.StatusFound)

	case path == "/redirect-cache/index.html":
		// The script is reached through a 302: the hop has to run its own
		// cache lookup, and be stored under its own URL.
		res.Write([]byte("<!DOCTYPE html><script src='/redirect/to?to=/redirect-cache/script.js'></script>"))

	case path == "/redirect-cache/script.js":
		res.Header().Set("Cache-Control", "max-age=3600")
		res.Header().Set("Content-Type", "application/javascript")
		res.Write([]byte("window.redirectedScript = true;"))

	case path == "/redirect-stale/index.html":
		res.Write([]byte("<!DOCTYPE html><script src='script.js'></script>"))

	case path == "/redirect-stale/script.js":
		// A revalidation (conditional request) is answered with a redirect
		// instead of a 304. The validators were issued for this URL and must
		// not follow the request to the target, which echoes what it got.
		if req.Header.Get("If-None-Match") != "" || req.Header.Get("If-Modified-Since") != "" {
			http.Redirect(res, req, "/redirect-stale/headers.js", http.StatusFound)
			return
		}
		res.Header().Set("Cache-Control", "max-age=1")
		res.Header().Set("ETag", `"redirect-stale"`)
		res.Header().Set("Last-Modified", lmForVersion(0))
		res.Header().Set("Content-Type", "application/javascript")
		res.Write([]byte("window.stale = true;"))

	case path == "/redirect-stale/headers.js":
		hdrs, err := json.Marshal(req.Header)
		if err != nil {
			http.Error(res, err.Error(), http.StatusInternalServerError)
			return
		}
		res.Header().Set("Content-Type", "application/javascript")
		fmt.Fprintf(res, "window.echoedHeaders = %s;", hdrs)

	case strings.HasPrefix(path, "/cache/"):
		req.URL.Path = path[len("/cache"):]
		res.Header().Set("Cache-Control", "max-age=3600")
		res.Header().Set("Content-Type", "text/html")
		res.Write([]byte("<html><body>cache</body></html>"))

	case strings.HasPrefix(path, "/no-store/"):
		req.URL.Path = path[len("/no-store"):]
		res.Header().Set("Cache-Control", "no-store")
		res.Header().Set("Content-Type", "text/html")
		res.Write([]byte("<html><body>no-store</body></html>"))

	default:
		http.NotFound(res, req)
	}
}

// env returns the env value corresponding to the key or the default string.
func env(key, dflt string) string {
	val, ok := os.LookupEnv(key)
	if !ok {
		return dflt
	}

	return val
}

// envInt returns the env value parsed as int, or the default on missing/invalid.
func envInt(key string, dflt int) int {
	val, ok := os.LookupEnv(key)
	if !ok {
		return dflt
	}
	n, err := strconv.Atoi(val)
	if err != nil {
		return dflt
	}
	return n
}
