//! A browser's WebSocket frame (untrusted): decoding never panics.
#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Ok(text) = std::str::from_utf8(data) {
        use glpi_realtime::protocol::{ClientMsg, Decoded, decode, valid_world_game};
        if let Decoded::Ok(env) = decode(text)
            && let ClientMsg::WorldGame { m, k, a } = &env.msg
        {
            let _ = valid_world_game(m, k, a);
        }
    }
});
