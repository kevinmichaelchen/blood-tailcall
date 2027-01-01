// A small upstream with the shape of jsonplaceholder: 100 posts by 10 users.
// It also works as the HTTP proxy that the benchmark configuration points at.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
)

type post struct {
	UserID int    `json:"userId"`
	ID     int    `json:"id"`
	Title  string `json:"title"`
	Body   string `json:"body"`
}

func words(seed, n int) string {
	list := strings.Fields("river stone lantern copper meadow signal harbor violet engine paper orbit willow canyon ember glass")
	out := make([]string, n)
	for i := range out {
		out[i] = list[(seed*7+i*5+i*i)%len(list)]
	}
	return strings.Join(out, " ")
}

func user(id int) map[string]any {
	return map[string]any{
		"id": id, "name": words(id, 2), "username": words(id+3, 1), "email": fmt.Sprintf("user%d@example.test", id),
		"address": map[string]any{"street": words(id+1, 2), "suite": "Apt. " + strconv.Itoa(id), "city": words(id+2, 1), "zipcode": "00000", "geo": map[string]string{"lat": "-37.3159", "lng": "81.1496"}},
		"phone":   "000-000", "website": "example.test", "company": map[string]string{"name": words(id+4, 2), "catchPhrase": words(id+5, 5), "bs": words(id+6, 4)},
	}
}

func main() {
	addr := "127.0.0.1:3000"
	if len(os.Args) > 1 {
		addr = os.Args[1]
	}
	posts := make([]post, 100)
	for i := range posts {
		posts[i] = post{i/10 + 1, i + 1, words(i, 7), words(i, 11) + "\n" + words(i+1, 12)}
	}
	allPosts, _ := json.MarshalIndent(posts, "", "  ")
	users := map[string][]byte{}
	for i := 1; i <= 10; i++ {
		users[strconv.Itoa(i)], _ = json.MarshalIndent(user(i), "", "  ")
	}
	var hits, spans atomic.Int64
	reply := func(w http.ResponseWriter, b []byte) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		w.Write(b)
	}
	log.Fatal(http.ListenAndServe(addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path == "/v1/traces" { // an OTLP collector that only counts
			b, _ := io.ReadAll(r.Body)
			spans.Add(int64(bytes.Count(b, []byte(`"startTimeUnixNano"`))))
			reply(w, []byte("{}"))
			return
		}
		if path == "/spans" {
			fmt.Fprint(w, spans.Load())
			return
		}
		if path != "/hits" {
			hits.Add(1)
		}
		switch {
		case path == "/posts":
			reply(w, allPosts)
		case path == "/users":
			list := []json.RawMessage{}
			for _, id := range r.URL.Query()["id"] {
				if b, ok := users[id]; ok {
					list = append(list, b)
				}
			}
			b, _ := json.Marshal(list)
			reply(w, b)
		case strings.HasPrefix(path, "/users/") && users[path[7:]] != nil:
			reply(w, users[path[7:]])
		case path == "/hits":
			fmt.Fprint(w, hits.Load())
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, "{}")
		}
	})))
}
