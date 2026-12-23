local DAMAGE_BONUS = 0.5

return {
  id = "ember_charm",
  name = "Ember Charm",
  register = function(mod, collectibleId)
    mod:AddCallback(ModCallbacks.MC_EVALUATE_CACHE, function(_, player, cacheFlag)
      if cacheFlag ~= CacheFlag.CACHE_DAMAGE then
        return
      end
      if player:HasCollectible(collectibleId) then
        player.Damage = player.Damage + DAMAGE_BONUS
      end
    end, CacheFlag.CACHE_DAMAGE)
  end,
}
