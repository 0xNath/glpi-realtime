//! Valkey/Redis Lua scripts for atomic shared-draft and pasted-image mutations.

/// Writes a draft atomically, incrementing `rev`, maintaining the room index hash,
/// promoting pre-uploaded pasted images from their short reservation TTL to full `ttl_secs`,
/// and refreshing attached pasted image TTLs on every subsequent update.
/// KEYS: `[draft_key, index_key, image_index_key]`
/// ARGV: `[expected_conn, draft_json, mode ("write" | "owner"), ttl_secs, index_field, max_drafts, expected_rev ("" or u64), image_key_prefix]`
/// Returns `[status, json]` where `status` is `"ok"`, `"locked"`, `"too_many_drafts"`, `"not_found"`, or `"stale"`.
pub(super) const WRITE: &str = r#"
local cur = redis.call('GET', KEYS[1])
local next_rev = 1
local owned_pre_img = false
if cur then
  local decoded = cjson.decode(cur)
  if decoded.writer.conn ~= ARGV[1] then
    return {'locked', cur}
  end
  if ARGV[7] and ARGV[7] ~= '' and (decoded.rev or 0) ~= tonumber(ARGV[7]) then
    return {'stale', ''}
  end
  next_rev = (decoded.rev or 0) + 1
else
  if ARGV[3] == 'owner' then
    return {'not_found', ''}
  end
  if ARGV[7] and ARGV[7] ~= '' then
    return {'stale', ''}
  end
  local slot = redis.call('HGET', KEYS[2], ARGV[5])
  if slot then
    if string.sub(slot, 1, 4) == 'img:' then
      if slot ~= ('img:' .. ARGV[1]) then
        return {'locked_slot', ''}
      end
      owned_pre_img = true
    end
  else
    local existing = redis.call('HGETALL', KEYS[2])
    if (#existing / 2) >= tonumber(ARGV[6]) then
      return {'too_many_drafts', ''}
    end
  end
end
local obj = cjson.decode(ARGV[2])
obj.rev = next_rev
local encoded = cjson.encode(obj)
redis.call('SET', KEYS[1], encoded, 'EX', ARGV[4])
redis.call('HSET', KEYS[2], ARGV[5], '1')
redis.call('HEXPIRE', KEYS[2], ARGV[4], 'FIELDS', 1, ARGV[5])
if KEYS[3] and KEYS[3] ~= '' then
  local imgs = redis.call('HGETALL', KEYS[3])
  if cur or owned_pre_img then
    local ttl_ms = tonumber(ARGV[4]) * 1000
    for i = 1, #imgs, 2 do
      redis.call('HEXPIRE', KEYS[3], ARGV[4], 'FIELDS', 1, imgs[i])
      redis.call('PEXPIRE', ARGV[8] .. imgs[i], ttl_ms)
    end
  elseif #imgs > 0 then
    for i = 1, #imgs, 2 do
      redis.call('DEL', ARGV[8] .. imgs[i])
    end
    redis.call('DEL', KEYS[3])
  end
end
return {'ok', encoded}
"#;

/// Deletes the draft if `writer.conn == ARGV[1]`, removes it from the room index hash,
/// and deletes any pasted images attached to it.
/// KEYS: `[draft_key, index_key, image_index_key]`
/// ARGV: `[expected_conn, index_field, image_key_prefix]`
pub(super) const END: &str = r#"
local cur = redis.call('GET', KEYS[1])
if cur and cjson.decode(cur).writer.conn == ARGV[1] then
  redis.call('DEL', KEYS[1])
  redis.call('HDEL', KEYS[2], ARGV[2])
  local imgs = redis.call('HGETALL', KEYS[3])
  for i = 1, #imgs, 2 do
    redis.call('DEL', ARGV[3] .. imgs[i])
  end
  redis.call('DEL', KEYS[3])
  return 1
end
return 0
"#;

/// Stores a pasted image for a draft if no writer owns the draft yet or the caller is the
/// writer, enforcing both `MAX_DRAFTS_PER_ROOM` (via `rt:dl:{room}`) and `MAX_IMAGES_PER_DRAFT`.
/// Pre-draft image reservations are bound to `img:{caller_conn}` with a short 60 s TTL (promoted
/// to full `ttl_secs` by `WRITE` once the draft is created) to prevent both pre-draft image
/// poisoning and 24 h room-slot lockout.
/// KEYS: `[draft_key, image_key, image_index_key, room_index_key]`
/// ARGV: `[caller_conn, image_id, image_json, ttl_secs, max_images, index_field, max_drafts, image_key_prefix]`
pub(super) const PUT_IMAGE: &str = r#"
local cur = redis.call('GET', KEYS[1])
local slot = nil
local eff_ttl = tonumber(ARGV[4])
if cur then
  if cjson.decode(cur).writer.conn ~= ARGV[1] then
    return 'locked'
  end
else
  slot = redis.call('HGET', KEYS[4], ARGV[6])
  if slot and slot ~= '1' and slot ~= ('img:' .. ARGV[1]) then
    return 'locked'
  end
  if not slot then
    local drafts = redis.call('HGETALL', KEYS[4])
    if (#drafts / 2) >= tonumber(ARGV[7]) then
      return 'too_many_drafts'
    end
  end
  if slot ~= ('img:' .. ARGV[1]) then
    local stale = redis.call('HGETALL', KEYS[3])
    for i = 1, #stale, 2 do
      redis.call('DEL', ARGV[8] .. stale[i])
    end
    if #stale > 0 then
      redis.call('DEL', KEYS[3])
    end
  end
  eff_ttl = math.min(eff_ttl, 60)
end
if not redis.call('HGET', KEYS[3], ARGV[2]) then
  local existing = redis.call('HGETALL', KEYS[3])
  if (#existing / 2) >= tonumber(ARGV[5]) then
    return 'too_many'
  end
end
if not cur then
  redis.call('HSET', KEYS[4], ARGV[6], 'img:' .. ARGV[1])
  redis.call('HEXPIRE', KEYS[4], eff_ttl, 'FIELDS', 1, ARGV[6])
end
redis.call('SET', KEYS[2], ARGV[3], 'EX', eff_ttl)
redis.call('HSET', KEYS[3], ARGV[2], '1')
redis.call('HEXPIRE', KEYS[3], eff_ttl, 'FIELDS', 1, ARGV[2])
return 'ok'
"#;
