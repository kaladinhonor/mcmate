// SPDX-License-Identifier: MIT
// Modified copy of mineflayer-pathfinder 2.4.5 `lib/goto.js` (Copyright (c) 2020 Karang, MIT License; full text in THIRD_PARTY_NOTICES.md).
// mcai (Gorev 18, upstream #375 / 84c3bd2): documented in vendor/yamalar/BENIOKU.md.
// A* basarisiz ya da hala dilimleniyorken en iyi dugumunu (baslangic) bos yol olarak verir; eski dinleyici bos yolu
// "yurunecek bir sey kalmadi" sayip resolve ediyordu: ulasilamaz hedef ulasilmis gibi, suren aramanin dilimleri de
// erken bitmis gibi gorunuyordu. Artik yalniz 'success' + bos yol resolve; noPath/timeout reject, 'partial' beklenir.
// Eski davranis: MCAI_PATHFINDER_GOTO_LEGACY=1.
function error (name, message) {
  const err = new Error(message)
  err.name = name
  return err
}

/**
   * Adds a easy-to-use API wrapper for quickly executing a goal and running
   * a callback when that goal is reached. This function serves to remove a
   * lot of boilerplate code for quickly executing a goal.
   *
   * @param {Bot} bot - The bot.
   * @param {Goal} goal - The goal to execute.
   * @returns {Promise} - resolves on success, rejects on error
   */
function goto (bot, goal) {
  return new Promise((resolve, reject) => {
    function goalReached () {
      cleanup()
    }

    function noPathListener (results) {
      if (process.env.MCAI_PATHFINDER_GOTO_LEGACY === '1') {
        if (results.path.length === 0) {
          cleanup()
        } else if (results.status === 'noPath') {
          cleanup(error('NoPath', 'No path to the goal!'))
        } else if (results.status === 'timeout') {
          cleanup(error('Timeout', 'Took to long to decide path to goal!'))
        }
        return
      }
      // mcai #375: only a 'success' with nothing to walk means the goal is already met.
      if (results.status === 'noPath') {
        cleanup(error('NoPath', 'No path to the goal!'))
      } else if (results.status === 'timeout') {
        cleanup(error('Timeout', 'Took to long to decide path to goal!'))
      } else if (results.status === 'success' && results.path.length === 0) {
        cleanup()
      }
    }

    function goalChangedListener (newGoal) {
      if (newGoal !== goal) {
        cleanup(error('GoalChanged', 'The goal was changed before it could be completed!'))
      }
    }

    function pathStopped () {
      cleanup(error('PathStopped', 'Path was stopped before it could be completed! Thus, the desired goal was not reached.'))
    }

    function cleanup (err) {
      bot.removeListener('goal_reached', goalReached)
      bot.removeListener('path_update', noPathListener)
      bot.removeListener('goal_updated', goalChangedListener)
      bot.removeListener('path_stop', pathStopped)

      // Run callback on next event stack to let pathfinder properly cleanup,
      // otherwise chaining waypoints does not work properly.
      setTimeout(() => {
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }, 0)
    }

    bot.on('path_stop', pathStopped)
    bot.on('goal_reached', goalReached)
    bot.on('path_update', noPathListener)
    bot.on('goal_updated', goalChangedListener)
    bot.pathfinder.setGoal(goal)
  })
}

module.exports = goto
