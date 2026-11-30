//! Local viewer assets and certificate pin discovery, separate from media transport.
use anyhow::{Context, Result};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener},
    path::PathBuf,
    time::Duration,
};
pub fn start(quic: SocketAddr, fingerprint: &str) -> Result<()> {
    let http = SocketAddr::new(
        quic.ip(),
        quic.port().checked_add(1).context("HTTP port overflow")?,
    );
    let listener = TcpListener::bind(http)?;
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web");
    // The viewer pages come from the source tree, served fresh on every request so a rebuilt
    // viewer reaches browsers without restarting the gateway. A binary run away from its checkout
    // (the household agent) has none: it still serves /config.json, which is all a client that
    // brings its own page needs.
    if std::fs::metadata(root.join("index.html")).is_err()
        || std::fs::metadata(root.join("dist/viewer.js")).is_err()
    {
        eprintln!(
            "no viewer pages at {}: serving /config.json only (bun install && bun run build in web/ for the viewer)",
            root.display()
        );
    }
    let config =
        format!("{{\"url\":\"https://{quic}/\",\"fingerprint\":\"{fingerprint}\"}}").into_bytes();
    std::thread::spawn(move || {
        for client in listener.incoming() {
            let Ok(mut client) = client else { break };
            let _ = client.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = client.set_write_timeout(Some(Duration::from_secs(2)));
            let mut input = [0u8; 8192];
            let Ok(n) = client.read(&mut input) else {
                continue;
            };
            let line = String::from_utf8_lossy(&input[..n]);
            let mut parts = line.lines().next().unwrap_or("").split_whitespace();
            let method = parts.next().unwrap_or("");
            let path = parts.next().unwrap_or("").split('?').next().unwrap_or("");
            let file = |name: &str| std::fs::read(root.join(name)).ok();
            // A build stamp is the content's hash, not its mtime: the viewer's watcher rewrites
            // every output on any change, and only a module whose code changed may swap.
            let modified = |name: &str| {
                use std::hash::{Hash, Hasher};
                std::fs::read(root.join(name)).ok().map(|bytes| {
                    let mut hasher = std::collections::hash_map::DefaultHasher::new();
                    bytes.hash(&mut hasher);
                    format!("{:016x}", hasher.finish()).into_bytes()
                })
            };
            let found = |mime, body: Option<Vec<u8>>| match body {
                Some(body) => ("200 OK", mime, body),
                None => ("404 Not Found", "text/plain", b"Not found".to_vec()),
            };
            let (code, mime, body) = if method != "GET" {
                (
                    "405 Method Not Allowed",
                    "text/plain",
                    b"GET required".to_vec(),
                )
            } else {
                // Built modules (`dist/<name>.js`) and their build stamps (`/build/<name>.js`), so
                // the page can hot-swap the ones built to be swapped (presenter, 2D controller)
                // and reload itself for the rest. Names are plain lowercase words: no paths.
                let module = |path: &str| {
                    path.strip_suffix(".js")
                        .filter(|name| !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase()))
                        .map(|name| format!("dist/{name}.js"))
                };
                match path {
                    "/" => found("text/html; charset=utf-8", file("index.html")),
                    // The presenter's stamp, for pages from before `/build/<name>.js`.
                    "/build" => found("text/plain", modified("dist/presenter.js")),
                    "/config.json" => ("200 OK", "application/json", config.clone()),
                    _ => match path.strip_prefix("/build/").and_then(module) {
                        Some(built) => found("text/plain", modified(&built)),
                        None => match path.strip_prefix('/').and_then(module) {
                            Some(built) => found("text/javascript; charset=utf-8", file(&built)),
                            None => found("text/plain", None),
                        },
                    },
                }
            };
            let header = format!(
                "HTTP/1.1 {code}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = client
                .write_all(header.as_bytes())
                .and_then(|()| client.write_all(&body));
        }
    });
    println!("VIEWER_READY http://{http}/");
    Ok(())
}
