//! TXT lookups through the system's name servers, mapped to AID error codes.

use std::time::Duration;

use hickory_resolver::config::{ResolverConfig, ResolverOpts};
use hickory_resolver::lookup::Lookup;
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::net::NetError;
use hickory_resolver::proto::rr::domain::usage::ONION;
use hickory_resolver::proto::rr::{Name, RData};
use hickory_resolver::system_conf::read_system_conf;
use hickory_resolver::TokioResolver;
use tokio::task::JoinSet;

use crate::errors::AidError;

/// How many name servers are asked at the same time.
const CONCURRENT_SERVERS: usize = 2;

/// The operating system's name servers and search list.
///
/// Each server has its own resolver because a shared pool returns the first empty answer
/// or REFUSED, and lets a silent server hide another server's NXDOMAIN.
pub(crate) struct SystemResolver {
    servers: Vec<TokioResolver>,
    suffixes: Vec<Name>,
    ndots: usize,
    attempts: usize,
}

/// A failed lookup.
#[derive(Debug)]
pub(crate) struct LookupError {
    pub(crate) error: AidError,
    /// A name server replied, so DNS works and asking for another name makes sense.
    pub(crate) answered: bool,
}

impl SystemResolver {
    /// Read the operating system's DNS configuration.
    pub(crate) fn from_system() -> Result<Self, AidError> {
        allow_no_servers(read_system_conf())
            .and_then(|(config, options)| Self::new(config, options))
            .map_err(|e| AidError::new("ERR_DNS_LOOKUP_FAILED", e.to_string()))
    }

    fn new(config: ResolverConfig, mut options: ResolverOpts) -> Result<Self, NetError> {
        // Retries happen in `ask_servers`, after every server had its turn.
        let attempts = std::mem::take(&mut options.attempts);
        let servers = config
            .name_servers
            .into_iter()
            .map(|server| {
                TokioResolver::builder_with_config(
                    ResolverConfig::from_parts(None, vec![], vec![server]),
                    TokioRuntimeProvider::default(),
                )
                .with_options(options.clone())
                .build()
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            servers,
            suffixes: config.domain.into_iter().chain(config.search).collect(),
            ndots: options.ndots,
            attempts,
        })
    }

    /// Query TXT records for `name`, joining the character-strings of each record.
    pub(crate) async fn lookup_txt(
        &self,
        name: &str,
        timeout: Duration,
    ) -> Result<Vec<String>, LookupError> {
        let mut failure = None;
        let lookup = match tokio::time::timeout(timeout, self.lookup(name, &mut failure)).await {
            Ok(Some(lookup)) => lookup,
            Ok(None) => return Err(lookup_error(failure.unwrap_or(NetError::NoConnections))),
            // Out of time while waiting for one server, but another one did answer.
            Err(_) => return Err(lookup_error(failure.unwrap_or(NetError::Timeout))),
        };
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

    /// Try `name` and its search-list variants, each on every server. `failure` is only
    /// about `name` itself: a variant can add a record but says nothing about the name.
    async fn lookup(&self, name: &str, failure: &mut Option<NetError>) -> Option<Lookup> {
        let name = match Name::from_utf8(name) {
            Ok(name) => name,
            Err(e) => {
                *failure = Some(e.into());
                return None;
            }
        };
        let mut absolute = name.clone();
        absolute.set_fqdn(true);
        let mut names = Vec::new();
        if !name.is_fqdn() && !ONION.zone_of(&name) {
            for suffix in &self.suffixes {
                match name.clone().append_domain(suffix) {
                    Ok(variant) if variant != absolute && !names.contains(&variant) => {
                        names.push(variant);
                    }
                    _ => {}
                }
            }
        }
        let position = if usize::from(name.num_labels()) > self.ndots {
            0
        } else {
            names.len()
        };
        names.insert(position, absolute);

        for (index, name) in names.iter().enumerate() {
            let mut variant_failure = None;
            let failure = if index == position {
                &mut *failure
            } else {
                &mut variant_failure
            };
            let lookup = self.ask_servers(name, failure).await;
            if lookup.is_some() {
                return lookup;
            }
        }
        None
    }

    /// Ask every server for one absolute name. Without a record, `failure` holds the most
    /// telling error so far, also when the caller gives up early.
    async fn ask_servers(&self, name: &Name, failure: &mut Option<NetError>) -> Option<Lookup> {
        for _ in 0..=self.attempts {
            for batch in self.servers.chunks(CONCURRENT_SERVERS) {
                let mut queries = JoinSet::new();
                for server in batch {
                    let (server, name) = (server.clone(), name.clone());
                    queries.spawn(async move { server.txt_lookup(name).await });
                }
                while let Some(Ok(result)) = queries.join_next().await {
                    match result {
                        Ok(lookup) => return Some(lookup),
                        Err(e) if failure.as_ref().is_none_or(|f| rank(&e) > rank(f)) => {
                            *failure = Some(e);
                        }
                        Err(_) => {}
                    }
                }
            }
            // Only silence is worth another round.
            if failure.as_ref().is_some_and(|f| rank(f) > 0) {
                break;
            }
        }
        None
    }
}

/// "No such record" outranks an error response, which outranks no response.
fn rank(error: &NetError) -> u8 {
    match error {
        e if e.is_no_records_found() => 2,
        NetError::Dns(_) => 1,
        _ => 0,
    }
}

fn lookup_error(error: NetError) -> LookupError {
    let message = match error {
        NetError::Timeout => "DNS query timeout".to_string(),
        _ => error.to_string(),
    };
    // NXDOMAIN and empty answers. SERVFAIL, REFUSED and the like are failures.
    let code = if error.is_no_records_found() {
        "ERR_NO_RECORD"
    } else {
        "ERR_DNS_LOOKUP_FAILED"
    };
    LookupError {
        error: AidError::new(code, message),
        answered: rank(&error) > 0,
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
pub(crate) mod tests {
    use super::*;
    use hickory_resolver::config::NameServerConfig;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, UdpSocket};
    use std::time::Instant;

    const NAME: &str = "_agent.example.com";
    const RECORD: &str = "v=aid2;u=https://example.com/mcp;p=mcp";

    #[derive(Clone, Copy, Debug)]
    pub(crate) enum Reply {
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

    pub(crate) const NOERROR: u8 = 0;
    const FORMERR: u8 = 1;
    pub(crate) const SERVFAIL: u8 = 2;
    pub(crate) const NXDOMAIN: u8 = 3;
    const NOTIMP: u8 = 4;
    pub(crate) const REFUSED: u8 = 5;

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

    /// Start a loopback DNS server on one port for UDP and TCP. `_agent._mcp.` names get the
    /// first reply, all others the second.
    fn spawn_dns((protocol, base): (Reply, Reply)) -> SocketAddr {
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
                let is_protocol = query.windows(5).any(|label| label == b"\x04_mcp");
                let out = match if is_protocol { protocol } else { base } {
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

    const SERVER_TIMEOUT: Duration = Duration::from_secs(2);

    pub(crate) fn resolver_by_name(servers: &[(Reply, Reply)]) -> SystemResolver {
        resolver_with_search(servers, vec![])
    }

    fn resolver_with_search(servers: &[(Reply, Reply)], search: Vec<Name>) -> SystemResolver {
        let servers = servers
            .iter()
            .map(|replies| {
                let addr = spawn_dns(*replies);
                let mut server = NameServerConfig::udp_and_tcp(addr.ip());
                for connection in &mut server.connections {
                    connection.port = addr.port();
                }
                server
            })
            .collect();
        let mut options = ResolverOpts::default();
        options.timeout = SERVER_TIMEOUT;
        SystemResolver::new(ResolverConfig::from_parts(None, search, servers), options).unwrap()
    }

    fn resolver_for(replies: &[Reply]) -> SystemResolver {
        resolver_by_name(&replies.iter().map(|r| (*r, *r)).collect::<Vec<_>>())
    }

    async fn lookup_within(
        replies: &[Reply],
        timeout: Duration,
    ) -> Result<Vec<String>, &'static str> {
        resolver_for(replies)
            .lookup_txt(NAME, timeout)
            .await
            .map_err(|e| e.error.error_code)
    }

    async fn lookup(replies: &[Reply]) -> Result<Vec<String>, &'static str> {
        lookup_within(replies, Duration::from_secs(20)).await
    }

    #[tokio::test]
    async fn an_answer_outranks_a_silent_server() {
        let mut cases = tokio::task::JoinSet::new();
        for (reply, expected) in [
            (Reply::Code(NXDOMAIN), Err("ERR_NO_RECORD")),
            (Reply::Code(NOERROR), Err("ERR_NO_RECORD")),
            (Reply::Code(REFUSED), Err("ERR_DNS_LOOKUP_FAILED")),
            (Reply::Txt, Ok(vec![RECORD.to_string()])),
        ] {
            for servers in [[reply, Reply::Silent], [Reply::Silent, reply]] {
                let expected = expected.clone();
                cases.spawn(async move {
                    let start = Instant::now();
                    assert_eq!(lookup(&servers).await, expected, "{servers:?}");
                    // One server timeout is 2 s; trying the silent server three times is 6 s.
                    let elapsed = start.elapsed();
                    assert!(elapsed < Duration::from_secs(5), "{servers:?} {elapsed:?}");
                });
            }
        }
        while let Some(case) = cases.join_next().await {
            case.unwrap();
        }
    }

    #[tokio::test]
    async fn an_answer_outranks_the_callers_timeout() {
        for reply in [NXDOMAIN, NOERROR] {
            assert_eq!(
                lookup_within(
                    &[Reply::Silent, Reply::Code(reply)],
                    Duration::from_millis(700)
                )
                .await,
                Err("ERR_NO_RECORD")
            );
        }
    }

    #[tokio::test]
    async fn the_name_itself_is_asked_everywhere_before_search_suffixes() {
        let search = vec![Name::from_ascii("_mcp.example.net").unwrap()];
        let resolve = |servers: Vec<(Reply, Reply)>| {
            let resolver = resolver_with_search(&servers, search.clone());
            async move {
                let mut failure = None;
                resolver.lookup(NAME, &mut failure).await.ok_or(failure)
            }
        };
        // The first server has a record only under the suffix, the second only the real name.
        let found = resolve(vec![
            (Reply::Txt, Reply::Code(NXDOMAIN)),
            (Reply::Code(NXDOMAIN), Reply::SlowTxt),
        ])
        .await
        .unwrap();
        assert_eq!(found.query().name().to_ascii(), "_agent.example.com.");
        let found = resolve(vec![(Reply::Txt, Reply::Code(NXDOMAIN))])
            .await
            .unwrap();
        assert_eq!(
            found.query().name().to_ascii(),
            "_agent.example.com._mcp.example.net."
        );
        // A failing suffix does not change what is known about the name itself.
        let err = resolve(vec![(Reply::Code(SERVFAIL), Reply::Code(NXDOMAIN))])
            .await
            .unwrap_err();
        assert!(err.unwrap().is_no_records_found());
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
        assert_eq!(err.error.error_code, "ERR_DNS_LOOKUP_FAILED");
        assert_eq!(err.error.message, "DNS query timeout");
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
            assert_eq!(err.error.error_code, "ERR_DNS_LOOKUP_FAILED");
        }

        #[test]
        fn other_configuration_errors_are_kept() {
            let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
            assert!(allow_no_servers(Err(missing.into())).is_err());
        }
    }
}
