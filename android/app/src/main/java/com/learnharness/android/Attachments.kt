package com.learnharness.android

import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Turns Android content URIs into real file paths the local server can read —
 * the phone's version of Electron's webUtils.getPathForFile(). On the Mac the
 * tutor reads your files where they are; here that is true for files in
 * shared storage once "All files access" is granted. Anything else (photo
 * picker, cloud providers, share sheet) is copied into
 * <app home>/Attachments/<date>/ and that copy's path is used.
 */
object Attachments {
    data class Picked(val name: String, val size: Long, val path: String)

    fun hasAllFilesAccess(): Boolean = Environment.isExternalStorageManager()

    fun resolve(context: Context, uri: Uri): Picked? {
        val (name, size) = describe(context, uri)
        directPath(context, uri)?.let { path ->
            val file = File(path)
            if (file.canRead()) return Picked(name ?: file.name, if (size >= 0) size else file.length(), file.path)
        }
        return copy(context, uri, name ?: "attachment", size)
    }

    private fun describe(context: Context, uri: Uri): Pair<String?, Long> {
        if (uri.scheme == "file") return uri.lastPathSegment to (uri.path?.let { File(it).length() } ?: -1L)
        return try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val n = c.getColumnIndex(OpenableColumns.DISPLAY_NAME).let { if (it >= 0) c.getString(it) else null }
                    val s = c.getColumnIndex(OpenableColumns.SIZE).let { if (it >= 0 && !c.isNull(it)) c.getLong(it) else -1L }
                    n to s
                } else null to -1L
            } ?: (null to -1L)
        } catch (_: Exception) {
            null to -1L
        }
    }

    /** Shared-storage documents map onto /storage/... paths (needs All files access to read). */
    private fun directPath(context: Context, uri: Uri): String? {
        if (uri.scheme == "file") return uri.path
        if (!hasAllFilesAccess()) return null
        if (uri.authority == "com.android.externalstorage.documents" && DocumentsContract.isDocumentUri(context, uri)) {
            return storagePath(DocumentsContract.getDocumentId(uri))
        }
        return null
    }

    /** "primary:Documents/Notes" → /storage/emulated/0/Documents/Notes; "1A2B-3C4D:x" → /storage/1A2B-3C4D/x. */
    fun storagePath(documentId: String): String? {
        val i = documentId.indexOf(':')
        if (i < 0) return null
        val volume = documentId.substring(0, i)
        val rest = documentId.substring(i + 1)
        val root = if (volume.equals("primary", ignoreCase = true)) Environment.getExternalStorageDirectory().path else "/storage/$volume"
        return if (rest.isEmpty()) root else "$root/$rest"
    }

    /** A folder chosen with the system picker (ACTION_OPEN_DOCUMENT_TREE) as a real path. */
    fun treePath(uri: Uri): String? {
        if (uri.authority != "com.android.externalstorage.documents") return null
        return storagePath(DocumentsContract.getTreeDocumentId(uri))
    }

    data class CopiedTree(val path: String, val files: Int, val truncated: Boolean)

    /** A chosen folder without All files access: copy its files (bounded) into
     *  <home>/Attachments/<date>/<folder>/, keeping the folder structure. */
    fun copyTree(context: Context, tree: Uri, maxFiles: Int = 2000, maxBytes: Long = 200L * 1024 * 1024): CopiedTree? {
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val rootName = context.contentResolver.query(
            DocumentsContract.buildDocumentUriUsingTree(tree, rootId),
            arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null,
        )?.use { if (it.moveToFirst()) it.getString(0) else null } ?: "Folder"
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val parent = File(File(context.filesDir, "home/Attachments"), day).apply { mkdirs() }
        val safeRoot = sanitize(rootName).ifBlank { "Folder" }
        var dest = File(parent, safeRoot)
        var n = 2
        while (dest.exists()) dest = File(parent, "$safeRoot (${n++})")
        dest.mkdirs()
        var files = 0
        var bytes = 0L
        var truncated = false
        val queue = ArrayDeque(listOf(rootId to dest))
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        )
        try {
            while (queue.isNotEmpty() && !truncated) {
                val (docId, dir) = queue.removeFirst()
                context.contentResolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId), columns, null, null, null)?.use { c ->
                    while (c.moveToNext()) {
                        val id = c.getString(0)
                        val name = sanitize(c.getString(1) ?: id).ifBlank { "file" }
                        if (c.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) {
                            queue.addLast(id to File(dir, name).apply { mkdirs() })
                            continue
                        }
                        val size = if (c.isNull(3)) 0L else c.getLong(3)
                        if (files >= maxFiles || bytes + size > maxBytes) { truncated = true; break }
                        context.contentResolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, id))?.use { input ->
                            File(dir, name).outputStream().use { input.copyTo(it, 1 shl 16) }
                        }
                        files++
                        bytes += size
                    }
                }
            }
        } catch (_: Exception) {
            if (files == 0) { dest.deleteRecursively(); return null }
        }
        return CopiedTree(dest.path, files, truncated)
    }

    private fun sanitize(name: String) = name.replace(Regex("[/\\\\:*?\"<>|\\u0000-\\u001f]"), "_")

    private fun copy(context: Context, uri: Uri, displayName: String, size: Long): Picked? {
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val dir = File(File(context.filesDir, "home/Attachments"), day).apply { mkdirs() }
        val safe = displayName.replace(Regex("[/\\\\:*?\"<>|\\u0000-\\u001f]"), "_").ifBlank { "attachment" }
        var target = File(dir, safe)
        var n = 2
        while (target.exists()) {
            // Same file picked twice: reuse it instead of piling up copies.
            if (size >= 0 && target.length() == size) return Picked(displayName, size, target.path)
            val dot = safe.lastIndexOf('.')
            target = File(dir, if (dot > 0) "${safe.substring(0, dot)} ($n)${safe.substring(dot)}" else "$safe ($n)")
            n++
        }
        return try {
            context.contentResolver.openInputStream(uri)?.use { input ->
                target.outputStream().use { input.copyTo(it, 1 shl 16) }
            } ?: return null
            Picked(displayName, target.length(), target.path)
        } catch (_: Exception) {
            target.delete()
            null
        }
    }
}
