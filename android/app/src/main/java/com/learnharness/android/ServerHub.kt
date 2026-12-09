package com.learnharness.android

import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet

/** Process-wide view of the local server's lifecycle (service → activity). */
object ServerHub {
    sealed interface State {
        data object Idle : State
        data class Preparing(val message: String, val progress: Float? = null) : State
        data class Ready(val url: String, val secret: String) : State
        data class Failed(val message: String, val logTail: String = "") : State
    }

    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(State) -> Unit>()

    @Volatile
    var state: State = State.Idle
        private set

    fun update(next: State) {
        state = next
        main.post { listeners.forEach { it(next) } }
    }

    /** Calls [listener] now (on the main thread) and on every change; returns an unsubscribe. */
    fun listen(listener: (State) -> Unit): () -> Unit {
        listeners.add(listener)
        main.post { listener(state) }
        return { listeners.remove(listener) }
    }
}
