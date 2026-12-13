import { Router, Request, Response, NextFunction } from 'express';
import { InventoryService } from '../services/inventoryService.js';
import { ItemFilterQuery } from '../models/types.js';
import { parseMapping, type CsvMapping } from '../services/inventoryCsv.js';

export function createItemRouter(service: InventoryService): Router {
  const router = Router();

  router.get('/', (req: Request, res: Response, next: NextFunction) => {
    try {
      const filters: ItemFilterQuery = {
        search: req.query.search as string | undefined,
        category: req.query.category as string | undefined,
        locationId: req.query.locationId ? Number(req.query.locationId) : undefined,
        tag: req.query.tag as string | undefined,
        limit: req.query.limit ? Number(req.query.limit) : 50,
        offset: req.query.offset ? Number(req.query.offset) : 0,
      };

      const items = service.listItems(filters);
      res.json({ data: items, count: items.length });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = service.getItem(Number(req.params.id));
      res.json({ data: result.item, history: result.history });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', (req: Request, res: Response, next: NextFunction) => {
    try {
      const item = service.createItem(req.body);
      res.status(201).json({ data: item });
    } catch (err) {
      next(err);
    }
  });

  router.post('/import', async (req: Request, res: Response, next: NextFunction) => {
    const reply = (status: number, data: unknown) => {
      if (!req.readableEnded) res.set('Connection', 'close');
      res.status(status).json(data);
    };
    const mediaType = req.get('content-type')?.split(';')[0].trim().toLowerCase();
    const encoding = req.get('content-encoding')?.toLowerCase();
    if (mediaType !== 'text/csv' || (encoding && encoding !== 'identity')) {
      return reply(415, { error: 'Send an uncompressed UTF-8 text/csv body' });
    }

    const dryRun = req.query.dryRun;
    if (dryRun !== undefined && dryRun !== 'true' && dryRun !== 'false') {
      return reply(400, { error: 'dryRun must be true or false' });
    }
    let mapping: CsvMapping;
    try {
      mapping = parseMapping(req.query.mapping);
    } catch {
      return reply(400, { error: 'mapping must be a JSON object from supported item fields to CSV headers' });
    }

    try {
      const result = await service.importItems(req.iterator({ destroyOnReturn: false }), dryRun !== 'false', mapping);
      reply(result.status, result.report);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const item = service.updateItem(Number(req.params.id), req.body);
      res.json({ data: item });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      service.deleteItem(Number(req.params.id));
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
