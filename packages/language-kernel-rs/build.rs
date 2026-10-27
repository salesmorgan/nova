//! Only the `addon` feature needs the napi build setup (and the node link
//! it expects); the pure-Rust default builds anywhere.
fn main() {
    if std::env::var_os("CARGO_FEATURE_ADDON").is_some() {
        napi_build::setup();
    }
}
