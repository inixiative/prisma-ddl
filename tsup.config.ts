import { node } from '@inixiative/config/tsup';

export default node({
  entry: [
    'src/cli.ts',
    'src/index.ts',
    'src/postgresql/index.ts',
    'src/mysql/index.ts',
    'src/sqlite/index.ts',
  ],
  splitting: true,
  minify: true,
  treeshake: true,
  platform: 'node',
});
