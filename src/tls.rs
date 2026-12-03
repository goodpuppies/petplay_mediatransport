//! Hybrid post-quantum TLS configuration and channel binding for all iroh endpoints.
//!
//! Every iroh endpoint in `petplay-media` starts from [`endpoint_builder`], which installs an
//! explicit `aws-lc-rs` [`CryptoProvider`] preferring `X25519MLKEM768` (never standalone ML-KEM,
//! so the X25519 half still protects the session if ML-KEM breaks, and vice versa).
//!
//! [`channel_binding`] exports 32 bytes of TLS 1.3 keying material from an established QUIC
//! connection so higher-layer ML-DSA-65 handshakes (`vrcPeers` `CHALLENGE`) can bind their
//! post-quantum identity signature to the exact `X25519MLKEM768`-protected transport session,
//! closing the gap while iroh's own `EndpointId` still uses Ed25519.

use anyhow::Result;
use data_encoding::BASE64URL_NOPAD;
use moq_tokio::iroh::web_transport_iroh::iroh::{
    Endpoint,
    endpoint::{Builder, Connection, presets},
};
use rustls::{
    NamedGroup,
    crypto::{CryptoProvider, aws_lc_rs},
};
use std::sync::Arc;

const CHANNEL_BINDING_LABEL: &[u8] = b"petplay:link:channel-binding:v1";

/// `aws-lc-rs` provider preferring hybrid `X25519MLKEM768` key exchange, with classical fallback
/// groups for relays or legacy peers, and no standalone ML-KEM groups.
pub fn crypto_provider() -> Arc<CryptoProvider> {
    use aws_lc_rs::kx_group::{SECP256R1, SECP384R1, X25519, X25519MLKEM768};
    Arc::new(CryptoProvider {
        kx_groups: vec![X25519MLKEM768, X25519, SECP256R1, SECP384R1],
        ..aws_lc_rs::default_provider()
    })
}

/// Minimal iroh endpoint builder with [`crypto_provider`] installed.
pub fn endpoint_builder() -> Builder {
    Endpoint::builder(presets::Minimal).crypto_provider(crypto_provider())
}

/// 32-byte TLS 1.3 channel binding (base64url, unpadded) derived from `connection`.
pub fn channel_binding(connection: &Connection) -> Result<String> {
    let mut material = [0u8; 32];
    connection
        .export_keying_material(&mut material, CHANNEL_BINDING_LABEL, b"")
        .map_err(|_| anyhow::anyhow!("TLS keying material export failed"))?;
    Ok(BASE64URL_NOPAD.encode(&material))
}

/// The TLS 1.3 key exchange group negotiated for `connection`, if available.
pub fn negotiated_kex(connection: &Connection) -> Option<NamedGroup> {
    let data = connection.handshake_data()?;
    let handshake = data
        .downcast::<noq_proto::crypto::rustls::HandshakeData>()
        .ok()?;
    handshake.negotiated_key_exchange_group
}

/// Whether the underlying iroh transport itself authenticates peer `EndpointId`s with a
/// post-quantum signature algorithm. Currently `false` because upstream iroh uses Ed25519
/// `EndpointId`s; higher layers use this flag to decide whether to require an extra ML-DSA
/// channel-binding handshake on upgraded direct connections. Flip to `true` once upstream iroh
/// migrates `EndpointId` to PQ signatures.
pub const fn transport_pq_authenticated() -> bool {
    false
}

/// Human-readable name for the negotiated key exchange group (for diagnostics/events).
pub fn negotiated_kex_name(connection: &Connection) -> Option<String> {
    negotiated_kex(connection).map(|group| format!("{group:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context;
    use moq_tokio::iroh::web_transport_iroh::iroh::{EndpointAddr, TransportAddr};
    use std::net::SocketAddr;

    #[test]
    fn prefers_hybrid_post_quantum_and_never_offers_standalone_ml_kem() {
        let groups: Vec<_> = crypto_provider()
            .kx_groups
            .iter()
            .map(|group| group.name())
            .collect();
        assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
        for standalone in [
            NamedGroup::MLKEM512,
            NamedGroup::MLKEM768,
            NamedGroup::MLKEM1024,
        ] {
            assert!(
                !groups.contains(&standalone),
                "{standalone:?} has no classical ECC half"
            );
        }
    }

    #[test]
    fn endpoints_negotiate_x25519_mlkem768_and_agree_on_channel_binding() -> Result<()> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        runtime.block_on(async {
            let alpn = b"petplay/test-pq/1";
            let server = endpoint_builder()
                .clear_relay_transports()
                .clear_address_lookup()
                .bind_addr("127.0.0.1:0".parse::<SocketAddr>()?)?
                .alpns(vec![alpn.to_vec()])
                .bind()
                .await?;
            let client = endpoint_builder()
                .clear_relay_transports()
                .clear_address_lookup()
                .bind_addr("127.0.0.1:0".parse::<SocketAddr>()?)?
                .bind()
                .await?;

            let mut addr = EndpointAddr::new(server.id());
            for sock in server.bound_sockets() {
                addr.addrs.insert(TransportAddr::Ip(sock));
            }

            let accept_task = tokio::spawn({
                let server = server.clone();
                async move {
                    let incoming = server.accept().await.context("server accept")?;
                    incoming.await.context("server handshake")
                }
            });

            let client_conn = client.connect(addr, alpn).await?;
            let server_conn = accept_task.await??;

            assert_eq!(
                negotiated_kex(&client_conn),
                Some(NamedGroup::X25519MLKEM768),
                "client must negotiate hybrid X25519MLKEM768"
            );
            assert_eq!(
                negotiated_kex(&server_conn),
                Some(NamedGroup::X25519MLKEM768),
                "server must negotiate hybrid X25519MLKEM768"
            );

            let client_cb = channel_binding(&client_conn)?;
            let server_cb = channel_binding(&server_conn)?;
            assert_eq!(client_cb.len(), 43, "32 bytes base64url unpadded = 43 chars");
            assert_eq!(client_cb, server_cb, "both peers must derive identical channel bindings");

            client.close().await;
            server.close().await;
            Ok(())
        })
    }
}
