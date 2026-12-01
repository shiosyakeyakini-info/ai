/** @type {import('jest').Config} */
export default {
	testEnvironment: 'node',
	roots: ['<rootDir>/test'],
	extensionsToTreatAsEsm: ['.ts'],
	moduleNameMapper: {
		// 試験では実設定(config.json)を読まず、ダミー設定を使う
		'^(?:@/|\\./)config\\.js$': '<rootDir>/test/stubs/config.ts',
		// 応答前の待機を省略する
		'^(?:@/|\\./|\\.\\./)+utils/sleep\\.js$': '<rootDir>/test/stubs/sleep.ts',
		'^@/(.*)\\.js$': '<rootDir>/src/$1',
		'^(\\.{1,2}/.*)\\.js$': '$1',
	},
	transform: {
		'^.+\\.ts$': ['ts-jest', { useESM: true, isolatedModules: true }],
	},
};
