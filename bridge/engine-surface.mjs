// Curated from demo/live-sprite-swap/{main,expanded_effects,event_context}.lua,
// content-contract/samples/ember-charm/item.lua and REPENTOGON docs/docs
// (enums/ModCallbacks.md and class references). No runtime checkout required.
// Names describe Lua capabilities only. They do not validate executable Lua.
const words = (text) => text.trim().split(/\s+/);
const members = (prefix, text) => words(text).map((name) => prefix + name);

export const ENGINE_SURFACE = Object.freeze({
  callbacks: Object.freeze(words(`
    MC_USE_ITEM MC_PRE_USE_ITEM MC_POST_USE_ITEM MC_USE_CARD MC_USE_PILL
    MC_EVALUATE_CACHE MC_POST_ADD_COLLECTIBLE MC_POST_PLAYER_INIT MC_POST_PLAYER_UPDATE
    MC_POST_PEFFECT_UPDATE MC_POST_PLAYER_RENDER MC_PRE_PLAYER_COLLISION
    MC_POST_GAME_STARTED MC_POST_NEW_LEVEL MC_POST_NEW_ROOM MC_POST_UPDATE MC_POST_RENDER
    MC_PRE_SPAWN_CLEAN_AWARD MC_POST_PLAYER_TRIGGER_ROOM_CLEAR MC_POST_GRID_ROCK_DESTROY
    MC_POST_GRID_ENTITY_DOOR_UPDATE MC_PLAYER_GRID_COLLISION MC_TEAR_GRID_COLLISION
    MC_ENTITY_TAKE_DMG MC_POST_ENTITY_TAKE_DMG MC_POST_ENTITY_KILL MC_POST_ENTITY_REMOVE
    MC_POST_NPC_INIT MC_NPC_UPDATE MC_PRE_NPC_COLLISION MC_POST_NPC_DEATH MC_POST_NPC_RENDER
    MC_POST_FIRE_TEAR MC_POST_TEAR_INIT MC_POST_TEAR_UPDATE MC_PRE_TEAR_COLLISION
    MC_POST_TEAR_COLLISION MC_POST_TEAR_RENDER MC_POST_FIRE_BOMB MC_POST_BOMB_INIT
    MC_POST_BOMB_UPDATE MC_PRE_BOMB_COLLISION MC_POST_LASER_INIT MC_POST_LASER_UPDATE
    MC_POST_KNIFE_UPDATE MC_PRE_KNIFE_COLLISION MC_POST_PROJECTILE_INIT
    MC_POST_PROJECTILE_UPDATE MC_PRE_PROJECTILE_COLLISION MC_POST_PROJECTILE_RENDER
    MC_FAMILIAR_INIT MC_FAMILIAR_UPDATE MC_PRE_FAMILIAR_COLLISION MC_POST_FAMILIAR_RENDER
    MC_POST_PICKUP_INIT MC_POST_PICKUP_UPDATE MC_PRE_PICKUP_COLLISION MC_POST_PICKUP_COLLISION
    MC_POST_PICKUP_RENDER MC_POST_EFFECT_INIT MC_POST_EFFECT_UPDATE MC_POST_EFFECT_RENDER
  `)),
  apis: Object.freeze([
    ...words("Game Vector EntityRef Color Sprite RNG GetPtrHash RandomVector"),
    ...members("Isaac.", `Spawn FindByType FindInRadius GetRoomEntities GetPlayer GetItemConfig
      GetItemIdByName GetEntityVariantByName GetEntityTypeByName WorldToScreen RenderText
      GetScreenWidth GetScreenHeight Explode`),
    ...members("Game:", "GetRoom GetLevel GetFrameCount GetNumPlayers ShakeScreen SpawnParticles"),
    ...members("Level:", "GetCurrentRoomIndex GetCurrentRoomDesc GetStage GetAbsoluteStage GetCurses"),
    ...members("Room:", `GetType GetFrameCount IsFirstVisit IsClear GetAliveEnemiesCount GetCenterPos
      GetTopLeftPos GetBottomRightPos GetClampedPosition IsPositionInRoom CheckLine
      FindFreePickupSpawnPosition FindFreeTilePosition GetGridIndex GetGridPosition GetGridSize
      GetGridWidth GetGridEntity GetGridEntityFromPos GetGridCollisionAtPos GetDoor GetDoorSlotPosition`),
    ...members("GridEntity:", "GetType GetVariant GetSprite ToDoor ToRock ToPit"),
    ...members("GridEntity.", "Position State Desc"),
    ...members("GridEntityDoor:", "IsOpen IsLocked Open Close GetExtraSprite PlayAnimation"),
    ...members("GridEntityDoor.", "TargetRoomType Slot Direction"),
    ...members("Entity:", `ToPlayer ToProjectile ToNPC ToEffect ToTear ToFamiliar ToPickup ToBomb
      ToLaser ToKnife GetSprite GetData GetDropRNG Exists IsDead IsEnemy IsActiveEnemy
      IsVulnerableEnemy IsBoss IsFlying HasMortalDamage HasEntityFlags AddEntityFlags
      ClearEntityFlags TakeDamage AddPoison AddBurn AddSlowing AddCharmed AddConfusion
      AddFear AddFreeze SetColor Remove Kill Die`),
    ...members("Entity.", `Type Variant SubType Position Velocity Size FrameCount InitSeed Parent
      SpawnerEntity SpawnerType Target HitPoints MaxHitPoints CollisionDamage Color Visible
      EntityCollisionClass GridCollisionClass SpriteScale SpriteOffset`),
    ...members("EntityPlayer:", `HasCollectible GetCollectibleNum GetCollectibleRNG GetPlayerType
      GetActiveItem GetActiveCharge GetBatteryCharge SetActiveCharge GetHearts GetMaxHearts
      GetSoulHearts GetNumCoins GetNumKeys GetNumBombs AddCoins AddKeys AddBombs AddHearts
      AddMaxHearts AddSoulHearts AddBlackHearts AddEternalHearts AddBoneHearts AddGoldenHearts
      AddRottenHearts AddCacheFlags EvaluateItems CheckFamiliar AddBlueFlies AddBlueSpider
      GetFireDirection GetShootingInput GetMovementInput GetAimDirection FireTear FireBomb
      FireBrimstone FireTechLaser FireTechXLaser SetMinDamageCooldown`),
    ...members("EntityPlayer.", `CanFly Damage MoveSpeed Luck MaxFireDelay FireDelay TearRange
      ShotSpeed TearFlags TearColor ControllerIndex`),
    ...members("EntityFamiliar:", "FollowParent AddToFollowers AddToOrbit GetOrbitPosition FireProjectile CanBlockProjectiles"),
    ...members("EntityFamiliar.", "Player OrbitDistance OrbitSpeed FireCooldown"),
    ...members("EntityTear:", "AddTearFlags HasTearFlags ClearTearFlags ChangeVariant FireSplitTear GetHitList"),
    ...members("EntityTear.", "TearFlags Height FallingSpeed FallingAcceleration Scale"),
    ...members("EntityProjectile:", "HasProjectileFlags AddProjectileFlags ClearProjectileFlags Deflect"),
    ...members("EntityProjectile.", "ProjectileFlags Height FallingSpeed FallingAccel Scale"),
    ...members("EntityBomb:", "AddTearFlags SetExplosionCountdown GetExplosionCountdown"),
    ...members("EntityBomb.", "ExplosionDamage RadiusMultiplier"),
    ...members("EntityLaser.", "Timeout AngleDegrees MaxDistance"),
    ...members("EntityNPC:", "GetPlayerTarget IsChampion Morph FireProjectiles"),
    ...members("EntityNPC.", "State StateFrame"),
    ...members("EntityPickup:", "Morph IsShopItem"),
    ...members("EntityPickup.", "Price ShopItemId OptionsPickupIndex Wait Timeout"),
    ...members("EntityEffect:", "SetTimeout SetRadii FollowParent"),
    ...members("EntityEffect.", "Timeout LifeSpan Scale"),
    ...members("Sprite:", `Load ReplaceSpritesheet LoadGraphics Play IsPlaying IsFinished IsEventTriggered
      GetFrame SetFrame Update Render`),
    ...members("Sprite.", "Scale Color Rotation Offset FlipX FlipY"),
    ...members("Vector.", "Zero FromAngle X Y"),
    ...members("Vector:", "Distance DistanceSquared Length LengthSquared Normalized Resized Rotated GetAngleDegrees"),
    ...members("RNG:", "RandomInt RandomFloat SetSeed"),
  ]),
  constants: Object.freeze([
    ...members("EntityType.ENTITY_", `PLAYER TEAR FAMILIAR BOMB PICKUP LASER KNIFE PROJECTILE
      EFFECT ATTACKFLY DIP POOTER SPIDER`),
    ...members("CacheFlag.CACHE_", "DAMAGE FIREDELAY SPEED RANGE SHOTSPEED LUCK FLYING FAMILIARS TEARFLAG TEARCOLOR"),
    ...members("EntityPartition.", "ENEMY PLAYER TEAR FAMILIAR PICKUP"),
    ...members("EntityFlag.FLAG_", "FRIENDLY CHARM POISON FREEZE SLOW CONFUSION FEAR"),
    ...members("DamageFlag.DAMAGE_", "EXPLOSION FAKE FIRE POISON_BURN LASER"),
    ...members("TearFlags.TEAR_", `HOMING SPECTRAL PIERCING POISON BURN SLOW FEAR CHARM BOUNCE
      SPLIT ORBIT GLOW EXPLOSIVE CONFUSION KNOCKBACK CONTINUUM BOOMERANG GROW SHRINK WIGGLE`),
    ...members("PickupVariant.PICKUP_", "BOMB CHEST COIN COLLECTIBLE GRAB_BAG HEART KEY LIL_BATTERY PILL TAROTCARD TRINKET"),
    ...members("HeartSubType.HEART_", "FULL HALF SOUL BLACK ETERNAL GOLDEN BONE ROTTEN"),
    ...members("CoinSubType.COIN_", "PENNY NICKEL DIME"),
    ...members("FamiliarVariant.", "BROTHER_BOBBY CUBE_OF_MEAT DRY_BABY LEECH PUNCHING_BAG SACRIFICIAL_DAGGER"),
    ...members("EffectVariant.", "POOF01 BOMB_EXPLOSION PLAYER_CREEP_RED PLAYER_CREEP_GREEN PLAYER_CREEP_BLACK"),
    ...members("RoomType.ROOM_", "DEFAULT BOSS SHOP TREASURE SECRET DEVIL ANGEL CHALLENGE"),
    ...members("GridEntityType.GRID_", "ROCK PIT DOOR POOP SPIKES TNT"),
    ...members("DoorSlot.", "LEFT0 UP0 RIGHT0 DOWN0 LEFT1 UP1 RIGHT1 DOWN1"),
    ...members("Direction.", "NO_DIRECTION LEFT UP RIGHT DOWN"),
    ...words("TearVariant.BLUE TearVariant.BLOOD ProjectileFlags.CANT_HIT_PLAYER ActiveSlot.SLOT_PRIMARY UseFlag.USE_CARBATTERY"),
  ]),
});

const assets = ["icon", "tear", "projectile", "placed_object", "effect"];

export function validateComposition(composition) {
  if (!composition || typeof composition !== "object" || Array.isArray(composition)) {
    throw new Error("Expected a composition object");
  }
  function list(field, limit, vocabulary) {
    const values = composition[field];
    if (!Array.isArray(values) || !values.length || values.length > limit) {
      throw new Error(`composition.${field} requires 1 to ${limit} entries`);
    }
    const result = new Set();
    for (const value of values) {
      if (typeof value !== "string" || value.length > 240 || !value.trim()) {
        throw new Error(`composition.${field} requires nonempty strings up to 240 characters`);
      }
      const name = value.trim();
      if (vocabulary && !vocabulary.includes(name)) {
        throw new Error(`Unknown composition.${field} entry "${name}"`);
      }
      result.add(name);
    }
    return [...result];
  }
  return {
    triggers: list("triggers", 16),
    callbacks: list("callbacks", 16, ENGINE_SURFACE.callbacks),
    apis: list("apis", 64, ENGINE_SURFACE.apis),
    actions: list("actions", 24),
    assets: list("assets", assets.length, assets),
  };
}

export function engineBrief(composition) {
  const { callbacks, apis } = validateComposition(composition);
  const selected = [...callbacks, ...apis].join(" ").toLowerCase();
  const constants = ENGINE_SURFACE.constants.filter((name) => {
    const group = name.split(".")[0].replace(/(SubType|Type|Variant|Flags?|Slot)$/, "");
    return group === "Entity" || selected.includes(group.toLowerCase());
  });
  return [
    "Use ModCallbacks.<name> for callbacks. Call Type:method on an instance.",
    `Callbacks: ${callbacks.join(", ")}`,
    `APIs: ${apis.join(", ")}`,
    `Example constants: ${constants.join(" ")}`,
  ].join("\n");
}
