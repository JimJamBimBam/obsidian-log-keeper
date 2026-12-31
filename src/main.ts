import { Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { Plugin, TFile, Editor, moment, FrontMatterCache, MarkdownFileInfo, MarkdownView, editorInfoField, getFrontMatterInfo } from 'obsidian'
import { LogKeeperTab, DEFAULT_SETTINGS, LogKeeperSettings } from './settings'
import { Moment } from 'moment'

interface YAMLProperty {
	property: string | undefined,
	value: unknown
}

interface FileState {
	lastMeaningfulSignature?: string
	pendingSignature?: string
	timer?: ReturnType<typeof setTimeout>
}

const LAST_MODIFIED_PROPERTY = 'last-modified'
const TIMESTAMP_FORMAT = 'YYYY-MM-DDTHH:mm:ss'
const DEBOUNCE_UPDATE_MS = 5_000

/**
 * @author James Sonneveld
 * @link https://github.com/JimJamBimBam
 */
export default class LogKeeperPlugin extends Plugin {
	settings: LogKeeperSettings
	private fileStates: Map<string, FileState> = new Map()

	async onload() {
		await this.loadSettings()

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new LogKeeperTab(this.app, this))

		// Only edits made on this device may arm a timestamp update. Reacting to
		// content that Obsidian Sync wrote would make every device with the note
		// open rewrite it, sending a new version back to the device being typed on.
		this.registerEditorExtension(EditorView.updateListener.of((update) => {
			if (!update.docChanged) {
				return
			}

			const info = update.state.field(editorInfoField, false)
			if (!info?.file || !info.editor) {
				return
			}

			// Table cells in live preview are nested editors that share the note's
			// info. Their edits are also dispatched to the note's own editor.
			const content = update.state.doc.toString()
			if (info.editor.getValue() !== content) {
				return
			}

			const isLocalEdit = update.transactions.some((transaction) =>
				transaction.docChanged && this.isLocalTransaction(transaction, info, content))
			if (!isLocalEdit) {
				return
			}

			void this.handleEditorContentChange(info.file, info.editor)
		}))

		this.registerEvent(this.app.workspace.on('file-open', (file) => {
			if (!(file instanceof TFile) || file.extension !== 'md') {
				return
			}
			void this.ensurePersistedSignatureSeeded(file)
		}))
	}

	onunload() {
		for (const state of this.fileStates.values()) {
			if (state.timer) {
				clearTimeout(state.timer)
			}
		}
		this.fileStates.clear()
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData())
	}

	async saveSettings() {
		await this.saveData(this.settings)
	}

	/**
	 * Obsidian tags every whole-document replacement with the user event 'set'.
	 * That covers content loaded from disk (Sync, other apps, our own frontmatter
	 * write), but also edits made in the Properties panel.
	 */
	private isLocalTransaction(transaction: Transaction, info: MarkdownFileInfo, content: string): boolean {
		if (transaction.annotation(Transaction.remote)) {
			return false
		}
		if (!transaction.isUserEvent('set')) {
			return true
		}
		if (!(info instanceof MarkdownView)) {
			return false
		}

		// When loading from disk, the view records the disk content in the
		// undocumented 'lastSavedData' before updating the editor. A Properties
		// edit reaches the editor first and is saved afterwards. If the field ever
		// disappears, treat the change as external: a missed timestamp is better
		// than a sync loop.
		const { lastSavedData } = info as unknown as { lastSavedData?: unknown }
		return typeof lastSavedData === 'string' && lastSavedData.replace(/\r\n?/g, '\n') !== content
	}

	private getFileState(filePath: string): FileState {
		let state = this.fileStates.get(filePath)
		if (!state) {
			state = {}
			this.fileStates.set(filePath, state)
		}
		return state
	}

	private async ensurePersistedSignatureSeeded(file: TFile): Promise<string | null> {
		const state = this.getFileState(file.path)
		if (state.lastMeaningfulSignature !== undefined) {
			return state.lastMeaningfulSignature
		}

		try {
			const signature = this.getContentSignature(await this.app.vault.cachedRead(file))
			if (state.lastMeaningfulSignature === undefined) {
				state.lastMeaningfulSignature = signature
			}
			return state.lastMeaningfulSignature ?? signature
		}
		catch {
			return null
		}
	}

	private async handleEditorContentChange(file: TFile, editor: Editor): Promise<void> {
		if (this.fileWithinIgnoredFolders(file)) {
			return
		}

		const state = this.getFileState(file.path)
		const currentSignature = this.getContentSignature(editor.getValue())
		let previousSignature: string | null | undefined = state.lastMeaningfulSignature

		if (previousSignature === undefined) {
			previousSignature = await this.ensurePersistedSignatureSeeded(file)
		}

		if (previousSignature === currentSignature) {
			state.lastMeaningfulSignature = currentSignature
			return
		}

		state.lastMeaningfulSignature = currentSignature
		this.scheduleFrontmatterUpdate(file, currentSignature)
	}

	private scheduleFrontmatterUpdate(file: TFile, scheduledSignature: string): void {
		const state = this.getFileState(file.path)
		if (state.timer) {
			clearTimeout(state.timer)
		}

		state.pendingSignature = scheduledSignature

		state.timer = setTimeout(() => {
			state.timer = undefined
			void this.flushScheduledFrontmatterUpdate(file, scheduledSignature)
		}, DEBOUNCE_UPDATE_MS)
	}

	private async flushScheduledFrontmatterUpdate(file: TFile, scheduledSignature: string): Promise<void> {
		const state = this.fileStates.get(file.path)
		if (!state) {
			return
		}

		if (this.fileWithinIgnoredFolders(file)) {
			state.pendingSignature = undefined
			return
		}

		if (state.pendingSignature !== scheduledSignature) {
			// Stale timer.
			return
		}

		if (state.lastMeaningfulSignature !== scheduledSignature) {
			// Content changed again after this timer was scheduled.
			return
		}

		const currentSignature = await this.getCurrentFileSignature(file)
		if (currentSignature === null) {
			state.pendingSignature = undefined
			return
		}

		if (currentSignature !== scheduledSignature) {
			// The editor changed without another local user transaction after this
			// update was scheduled (for example, Sync applied a remote edit). Do not
			// turn that programmatic change into a new local write. A subsequent local
			// edit will schedule its own update.
			state.lastMeaningfulSignature = currentSignature
			state.pendingSignature = undefined
			return
		}

		await this.updateFrontmatter(file)

		// Keep the signature as-is. A plugin self-write only touches the tracked
		// frontmatter property, so normalized content signature should not change.
		state.pendingSignature = undefined
	}

	private async getCurrentFileSignature(file: TFile): Promise<string | null> {
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view
			if (view instanceof MarkdownView && view.file?.path === file.path) {
				return this.getContentSignature(view.editor.getValue())
			}
		}

		try {
			const content = await this.app.vault.cachedRead(file)
			return this.getContentSignature(content)
		}
		catch {
			return null
		}
	}

	private getContentSignature(content: string): string {
		const normalizedContent = this.removeLastModifiedFromFrontmatter(content)
		return this.hashString(normalizedContent)
	}

	private removeLastModifiedFromFrontmatter(content: string): string {
		const frontMatterInfo = getFrontMatterInfo(content)

		if (!frontMatterInfo.exists) {
			return content
		}

		const frontmatterLines = frontMatterInfo.frontmatter.split(/\r?\n/)
		const bodyContent = content.substring(frontMatterInfo.contentStart)
		const filteredFrontmatter = this.removeTrackedPropertyFromFrontmatterLines(frontmatterLines)

		if (filteredFrontmatter.length === 0) {
			return bodyContent
		}

		return `---\n${filteredFrontmatter.join('\n')}\n---\n${bodyContent}`
	}

	private removeTrackedPropertyFromFrontmatterLines(lines: string[]): string[] {
		const filtered: string[] = []
		const keyPattern = /^(?:['"]?last-modified['"]?):.*$/

		for (let index = 0; index < lines.length; index++) {
			const line = lines[index]
			const keyMatch = line.match(keyPattern)
			if (!keyMatch) {
				filtered.push(line)
				continue
			}

			// Skip continuation lines (list items in Obsidian format)
			while (index + 1 < lines.length) {
				const nextLine = lines[index + 1]
				if (nextLine.trim().length === 0) {
					index++
					continue
				}
				const nextIndent = nextLine.match(/[\x20]{2}-[\x20]{1}.*/)?.[0].length ?? 0
				if (nextIndent > 0) {
					index++
					continue
				}
				break
			}
		}

		return filtered
	}

	private hashString(input: string): string {
		let hash = 5381
		for (let index = 0; index < input.length; index++) {
			hash = ((hash << 5) + hash) + input.charCodeAt(index)
			hash |= 0
		}
		return `sig-${(hash >>> 0).toString(16)}`
	}

	/**
	* Will attempt to update the 'last-modified' property of the frontmatter of the given file.
	* @author James Sonneveld https://github.com/JimJamBimBam
	* @param {TFile} file - The file that is having its frontmatter updated.
	* @returns {Promise<void>} Nothing
	*/
	async updateFrontmatter(file: TFile): Promise<void> {
		if (this.fileWithinIgnoredFolders(file)) {
			return
		}

		await this.app.fileManager.processFrontMatter(file, (yamlData) => {
			const frontmatter = yamlData as FrontMatterCache
			const yamlProperty: YAMLProperty = this.getPropertyFromFrontMatter(LAST_MODIFIED_PROPERTY, frontmatter)

			const isOneModificationPerDay = this.settings.oneModificationPerDay
			const updateInterval = this.settings.updateInterval

			const existingEntries = this.getNormalizedTimestampEntries(yamlProperty.value)
			const previousMoment = this.getLatestMomentFromEntries(existingEntries)
			const currentMoment = moment()
			const newEntry = currentMoment.format(TIMESTAMP_FORMAT)

			let shouldWrite = false
			const nextEntries = [...existingEntries]

			if (isOneModificationPerDay) {
				shouldWrite = true

				if (previousMoment?.isValid() && currentMoment.isSame(previousMoment, 'day')) {
					nextEntries[nextEntries.length - 1] = newEntry
				}
				else {
					nextEntries.push(newEntry)
				}
			}
			else {
				let secondsSinceLastUpdate = Infinity
				if (previousMoment?.isValid()) {
					secondsSinceLastUpdate = currentMoment.diff(previousMoment, 'seconds')
				}

				if (secondsSinceLastUpdate > updateInterval) {
					shouldWrite = true
					nextEntries.push(newEntry)
				}
			}

			if (shouldWrite) {
				frontmatter[LAST_MODIFIED_PROPERTY] = this.getNormalizedTimestampEntries(nextEntries)
			}
		})
	}

	/** 
	 * Compares the file parameter to the list of ignored folders, returning a boolean value.
	 * @param {TFile} file File to compare with the ignored folders list.
	 * @returns {boolean} Returns a boolean to say whether the file exists within the ignored folders.
	 */
	private fileWithinIgnoredFolders(file: TFile): boolean {
		return this.settings.ignoredFolders.some((folder: string) =>
			file.path.startsWith(folder + '/'))
	}

	/**
	 * @param property the 'key' of the frontmatter.
	 * @param fm the frontmatter object to get the property value from.
	 * @returns Returns the YAML Property with the property name and value as one object.
	 */
	private getPropertyFromFrontMatter(property: string, fm: FrontMatterCache): YAMLProperty {
		return {
			property: property,
			value: fm[property]
		}
	}

	/**
	 * Return a sorted and normalized array of timestamps from frontmatter.
	 * Invalid entries are ignored.
	 */
	private getNormalizedTimestampEntries(value: unknown): string[] {
		const parsedMoments: Moment[] = []
		const values = Array.isArray(value) ? value : [value]

		for (const entry of values) {
			if (typeof entry !== 'string') {
				continue
			}

			const parsed = moment(entry, TIMESTAMP_FORMAT, true)
			if (parsed.isValid()) {
				parsedMoments.push(parsed)
			}
		}

		return parsedMoments
			.sort((left, right) => left.valueOf() - right.valueOf())
			.map((timestamp) => timestamp.format(TIMESTAMP_FORMAT))
	}

	/**
	 * Attempts to return the latest moment in an array of timestamps.
	 * @param entries An ordered list of timestamp strings.
	 * @returns Returns most recent moment from entries or null if none is found.
	 */
	private getLatestMomentFromEntries(entries: string[]): Moment | null {
		if (entries.length === 0) {
			return null
		}

		const latestEntry = entries[entries.length - 1]
		const parsed = moment(latestEntry, TIMESTAMP_FORMAT, true)
		return parsed.isValid() ? parsed : null
	}
}
