//! TXT lookups through the system's name servers, mapped to AID error codes.

use std::time::Duration;

use hickory_resolver::config::{ResolverConfig, ResolverOpts};
use hickory_resolver::lookup::Lookup;
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::net::NetError;
use hickory_resolver::proto::rr::RData;
use hickory_resolver::system_conf::read_system_conf;
use hickory_resolver::TokioResolver;

use crate::errors::AidError;

/// The operating system's name servers, asked together first and then one by one.
pub(crate) struct SystemResolver {
    pool: TokioResolver,
    /// One resolver per name server; empty unless several are configured.
    servers: Vec<TokioResolver>,
}

impl SystemResolver {
    /// Read the operating system's DNS configuration.
    pub(crate) fn from_system() -> Result<Self, AidError> {
        allow_no_servers(read_system_conf())
            .and_then(|(config, options)| Self::new(config, options))
            .map_err(|e| AidError::new("ERR_DNS_LOOKUP_FAILED", e.to_string()))
    }

    fn new(mut config: ResolverConfig, options: ResolverOpts) -> Result<Self, NetError> {
        let build = |config: ResolverConfig| {
            TokioResolver::builder_with_config(config, TokioRuntimeProvider::default())
                .with_options(options.clone())
                .build()
        };
        for server in &mut config.name_servers {
            // NXDOMAIN from one server must not hide a record another one has.
            server.trust_negative_responses = false;
        }
        let servers = if config.name_servers.len() > 1 {
            config
                .name_servers
                .iter()
                .map(|server| {
                    let mut single = config.clone();
                    single.name_servers = vec![server.clone()];
                    build(single)
                })
                .collect::<Result<_, _>>()?
        } else {
            Vec::new()
        };
        Ok(Self {
            pool: build(config)?,
            servers,
        })
    }

    /// Query TXT records for `name`, joining the character-strings of each record.
    pub(crate) async fn lookup_txt(
        &self,
        name: &str,
        timeout: Duration,
    ) -> Result<Vec<String>, AidError> {
        let lookup = tokio::time::timeout(timeout, self.lookup(name))
            .await
            .map_err(|_| AidError::new("ERR_DNS_LOOKUP_FAILED", "DNS query timeout"))?
            .map_err(|e| {
                // NXDOMAIN and empty answers. SERVFAIL, REFUSED and the like are failures.
                let code = if e.is_no_records_found() {
                    "ERR_NO_RECORD"
                } else {
                    "ERR_DNS_LOOKUP_FAILED"
                };
                AidError::new(code, e.to_string())
            })?;
        Ok(lookup
            .answers()
            .iter()
            .filter_map(|record| match &record.data {
                RData::TXT(txt) => Some(
                    txt.txt_data
                        .iter()
                        .map(|part| String::from_utf8_lossy(part))
                        .collect::<String>(),
                ),
                _ => None,
            })
            .collect())
    }

    /// The pool stops at the first empty answer or REFUSED, even when another configured
    /// server (split DNS) has the record, so ask the others before giving up.
    async fn lookup(&self, name: &str) -> Result<Lookup, NetError> {
        let mut error = match self.pool.txt_lookup(name).await {
            Err(e @ NetError::Dns(_)) => e,
            result => return result,
        };
        for server in &self.servers {
            match server.txt_lookup(name).await {
                Ok(lookup) => return Ok(lookup),
                Err(e) if e.is_no_records_found() => error = e,
                Err(_) => {}
            }
        }
        Err(error)
    }
}

type SystemConfig = (ResolverConfig, ResolverOpts);

/// A configuration without name servers fails each lookup, which lets discovery go on to
/// the `.well-known` fallback. An unreadable configuration stays an error.
fn allow_no_servers(config: Result<SystemConfig, NetError>) -> Result<SystemConfig, NetError> {
    match config {
        Err(e) if e.to_string().contains("no nameservers found") => Ok((
            ResolverConfig::from_parts(None, vec![], vec![]),
            ResolverOpts::default(),
        )),
        config => config,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::config::NameServerConfig;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, UdpSocket};
    use std::time::Instant;

    const NAME: &str = "_agent.example.com";
    const RECORD: &str = "v=aid2;u=https://example.com/mcp;p=mcp";

    #[derive(Clone, Copy, Debug)]
    enum Reply {
        /// Response code with no answers.
        Code(u8),
        /// One TXT record split into two character-strings.
        Txt,
        /// The TXT record, 200 ms late.
        SlowTxt,
        /// Truncated over UDP, full answer over TCP.
        TruncatedThenTcp,
        /// Never answers.
        Silent,
    }

    const NOERROR: u8 = 0;
    const FORMERR: u8 = 1;
    const SERVFAIL: u8 = 2;
    const NXDOMAIN: u8 = 3;
    const NOTIMP: u8 = 4;
    const REFUSED: u8 = 5;

    fn response(query: &[u8], rcode: u8, answer: bool, truncated: bool) -> Vec<u8> {
        // The question follows the 12-byte header: labels, a zero byte, type and class.
        let question_end = 12 + query[12..].iter().position(|b| *b == 0).unwrap() + 5;
        let mut out = query[..2].to_vec();
        out.extend([0x81 | if truncated { 0x02 } else { 0 }, 0x80 | rcode]);
        out.extend([0, 1, 0, u8::from(answer), 0, 0, 0, 0]);
        out.extend(&query[12..question_end]);
        if answer {
            let (first, second) = RECORD.as_bytes().split_at(10);
            out.extend([0xc0, 12, 0, 16, 0, 1, 0, 0, 0, 60]);
            out.extend(((RECORD.len() + 2) as u16).to_be_bytes());
            for chunk in [first, second] {
                out.push(chunk.len() as u8);
                out.extend(chunk);
            }
        }
        out
    }

    /// Start a loopback DNS server on one port for UDP and TCP.
    fn spawn_dns(reply: Reply) -> SocketAddr {
        let (udp, tcp) = loop {
            let tcp = TcpListener::bind("127.0.0.1:0").unwrap();
            if let Ok(udp) = UdpSocket::bind(tcp.local_addr().unwrap()) {
                break (udp, tcp);
            }
        };
        let addr = udp.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 1500];
            while let Ok((len, peer)) = udp.recv_from(&mut buf) {
                let query = &buf[..len];
                let out = match reply {
                    Reply::Code(code) => response(query, code, false, false),
                    Reply::Txt => response(query, NOERROR, true, false),
                    Reply::SlowTxt => {
                        std::thread::sleep(Duration::from_millis(200));
                        response(query, NOERROR, true, false)
                    }
                    Reply::TruncatedThenTcp => response(query, NOERROR, false, true),
                    Reply::Silent => continue,
                };
                let _ = udp.send_to(&out, peer);
            }
        });
        std::thread::spawn(move || {
            for mut stream in tcp.incoming().flatten() {
                let mut len = [0u8; 2];
                if stream.read_exact(&mut len).is_err() {
                    continue;
                }
                let mut query = vec![0u8; u16::from_be_bytes(len) as usize];
                if stream.read_exact(&mut query).is_err() {
                    continue;
                }
                let out = response(&query, NOERROR, true, false);
                let _ = stream.write_all(&(out.len() as u16).to_be_bytes());
                let _ = stream.write_all(&out);
            }
        });
        addr
    }

    fn resolver_for(replies: &[Reply]) -> SystemResolver {
        let servers = replies
            .iter()
            .map(|reply| {
                let addr = spawn_dns(*reply);
                let mut server = NameServerConfig::udp_and_tcp(addr.ip());
                for connection in &mut server.connections {
                    connection.port = addr.port();
                }
                server
            })
            .collect();
        let mut options = ResolverOpts::default();
        options.timeout = Duration::from_secs(1);
        SystemResolver::new(ResolverConfig::from_parts(None, vec![], servers), options).unwrap()
    }

    async fn lookup(replies: &[Reply]) -> Result<Vec<String>, &'static str> {
        resolver_for(replies)
            .lookup_txt(NAME, Duration::from_secs(3))
            .await
            .map_err(|e| e.error_code)
    }

    #[tokio::test]
    async fn nxdomain_and_empty_answers_are_no_record() {
        for code in [NXDOMAIN, NOERROR] {
            assert_eq!(lookup(&[Reply::Code(code)]).await, Err("ERR_NO_RECORD"));
        }
    }

    #[tokio::test]
    async fn server_failures_are_lookup_failures() {
        for code in [FORMERR, SERVFAIL, NOTIMP, REFUSED] {
            assert_eq!(
                lookup(&[Reply::Code(code)]).await,
                Err("ERR_DNS_LOOKUP_FAILED"),
                "rcode {code}"
            );
        }
    }

    #[tokio::test]
    async fn timeout_is_a_lookup_failure_within_the_callers_limit() {
        let start = Instant::now();
        let err = resolver_for(&[Reply::Silent])
            .lookup_txt(NAME, Duration::from_millis(300))
            .await
            .unwrap_err();
        assert_eq!(err.error_code, "ERR_DNS_LOOKUP_FAILED");
        assert_eq!(err.message, "DNS query timeout");
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn joins_character_strings_over_udp_and_tcp() {
        for reply in [Reply::Txt, Reply::TruncatedThenTcp] {
            assert_eq!(lookup(&[reply]).await, Ok(vec![RECORD.to_string()]));
        }
    }

    #[tokio::test]
    async fn a_record_on_any_configured_server_is_found() {
        for first in [
            Reply::Code(NXDOMAIN),
            Reply::Code(NOERROR),
            Reply::Code(SERVFAIL),
            Reply::Code(REFUSED),
            Reply::Silent,
        ] {
            assert_eq!(
                lookup(&[first, Reply::SlowTxt]).await,
                Ok(vec![RECORD.to_string()]),
                "{first:?}"
            );
        }
    }

    #[tokio::test]
    async fn no_record_from_one_server_outranks_refusal_by_another() {
        for (a, b) in [(REFUSED, NXDOMAIN), (NOERROR, REFUSED)] {
            assert_eq!(
                lookup(&[Reply::Code(a), Reply::Code(b)]).await,
                Err("ERR_NO_RECORD")
            );
        }
    }

    // hickory reads resolv.conf only on these platforms.
    #[cfg(all(unix, not(any(target_os = "android", target_vendor = "apple"))))]
    mod resolv_conf {
        use super::*;
        use hickory_resolver::system_conf::parse_resolv_conf;

        #[test]
        fn options_and_search_list_are_kept() {
            let (config, options) = parse_resolv_conf(
                "nameserver 192.0.2.1\nnameserver 192.0.2.2\nsearch a.example b.example\noptions ndots:3 timeout:7 attempts:4",
            )
            .unwrap();
            let ips: Vec<_> = config
                .name_servers
                .iter()
                .map(|s| s.ip.to_string())
                .collect();
            assert_eq!(ips, ["192.0.2.1", "192.0.2.2"]);
            let search: Vec<_> = config.search.iter().map(|n| n.to_string()).collect();
            assert_eq!(search, ["a.example", "b.example"]);
            assert_eq!(
                (options.ndots, options.timeout, options.attempts),
                (3, Duration::from_secs(7), 4)
            );
        }

        #[tokio::test]
        async fn no_name_servers_fails_the_lookup_not_the_resolver() {
            let (config, options) = allow_no_servers(parse_resolv_conf("")).unwrap();
            let err = SystemResolver::new(config, options)
                .unwrap()
                .lookup_txt(NAME, Duration::from_secs(1))
                .await
                .unwrap_err();
            assert_eq!(err.error_code, "ERR_DNS_LOOKUP_FAILED");
        }

        #[test]
        fn other_configuration_errors_are_kept() {
            let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
            assert!(allow_no_servers(Err(missing.into())).is_err());
        }
    }
}
