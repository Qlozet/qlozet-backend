import { Test, TestingModule } from '@nestjs/testing';
import { UserEmbeddingsService } from './user-embeddings.service';
import { getModelToken } from '@nestjs/mongoose';
import { UserEmbedding } from './schemas/user-embedding.schema';
import { EventsService } from '../events/events.service';
import { CatalogService } from '../catalog/catalog.service';
import { UserService } from '../../ums/services/users.service';
import { EmbeddingsService } from '../embeddings/embeddings.service';
import { EventType } from '../events/enums/event-type.enum';

describe('UserEmbeddingsService', () => {
    let service: UserEmbeddingsService;

    const mockUserEmbeddingModel = {
        findOneAndUpdate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({}) }),
        findOne: jest.fn(),
    };

    const mockEventsService = {
        getRecentEvents: jest.fn(),
    };

    const mockCatalogService = {
        findByIds: jest.fn(),
    };

    const mockUserService = {
        findById: jest.fn().mockResolvedValue(null),
    };

    const mockEmbeddingsService = {
        generateEmbedding: jest.fn().mockResolvedValue(new Array(1536).fill(0.1)),
    };

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                UserEmbeddingsService,
                { provide: getModelToken(UserEmbedding.name), useValue: mockUserEmbeddingModel },
                { provide: EventsService, useValue: mockEventsService },
                { provide: CatalogService, useValue: mockCatalogService },
                { provide: UserService, useValue: mockUserService },
                { provide: EmbeddingsService, useValue: mockEmbeddingsService },
            ],
        }).compile();

        service = module.get<UserEmbeddingsService>(UserEmbeddingsService);
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('computeSessionStyleVector', () => {
        // One-hot style vectors: itemA points along axis 0, itemB along axis 1.
        const styleOf = (axis: number) => {
            const v = new Array(1536).fill(0);
            v[axis] = 1;
            return v;
        };
        const catalog = (ids: string[]) =>
            ids.map((id) => ({ itemId: id, embeddings: { e_style: styleOf(id === 'itemA' ? 0 : 1) } }));

        it('should filter events by sessionId', async () => {
            const events = [
                { eventType: EventType.VIEW_ITEM, properties: { itemId: 'itemA', sessionId: 'session1' }, timestamp: new Date() },
                { eventType: EventType.VIEW_ITEM, properties: { itemId: 'itemB', sessionId: 'session2' }, timestamp: new Date() },
            ];
            mockEventsService.getRecentEvents.mockResolvedValue(events);
            mockCatalogService.findByIds.mockImplementation(async (ids: string[]) => catalog(ids));

            const vector = await service.computeSessionStyleVector('user1', 'session1');

            // Only session1's item was looked up and counted.
            expect(mockCatalogService.findByIds).toHaveBeenCalledWith(['itemA']);
            expect(vector).toHaveLength(1536);
            expect(vector![0]).toBeCloseTo(1);
            expect(vector![1]).toBe(0);
        });

        it('counts an event that names its item as item_id', async () => {
            mockEventsService.getRecentEvents.mockResolvedValue([
                { eventType: EventType.CLICK_ITEM, properties: { item_id: 'itemB', sessionId: 's' }, timestamp: new Date() },
            ]);
            mockCatalogService.findByIds.mockImplementation(async (ids: string[]) => catalog(ids));

            const vector = await service.computeSessionStyleVector('user1', 's');

            expect(vector![1]).toBeCloseTo(1);
        });

        it('has no vector for a session with no events', async () => {
            mockEventsService.getRecentEvents.mockResolvedValue([]);
            expect(await service.computeSessionStyleVector('user1', 'none')).toBeNull();
        });
    });

    describe('blendVectors', () => {
        it('should result in weighted average', () => {
            const v1 = new Array(1536).fill(1).map(x => 1); // Normalized later
            const v2 = new Array(1536).fill(0);

            // v1 is session (all 1s), v2 is profile (all 0s)
            // alpha 0.7
            // result = 0.7 * 1 + 0.3 * 0 = 0.7
            // Normalized -> 0.7 / sqrt(1536 * 0.7^2) = 0.7 / (0.7 * sqrt(1536)) = 1/sqrt(1536)

            const result = service.blendVectors(v2, v1, 0.7);
            expect(result![0]).toBeCloseTo(1 / Math.sqrt(1536));
        });

        it('should handle nulls', () => {
            const v1 = new Array(1536).fill(1);
            expect(service.blendVectors(null, v1)).toEqual(v1);
            expect(service.blendVectors(v1, null)).toEqual(v1);
            expect(service.blendVectors(null, null)).toBeNull();
        });
    });
});
