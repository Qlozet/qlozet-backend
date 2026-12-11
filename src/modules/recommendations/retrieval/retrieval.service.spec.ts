import { Test, TestingModule } from '@nestjs/testing';
import { RetrievalService } from './retrieval.service';
import { VectorSearchService } from './vector-search.service';
import { CatalogService } from '../catalog/catalog.service';
import { getModelToken } from '@nestjs/mongoose';
import { Event } from '../events/schemas/event.schema';

describe('RetrievalService', () => {
    let service: RetrievalService;

    const mockVectorSearchService = {
        search: jest.fn(),
    };

    const mockCatalogService = {
        findRecent: jest.fn(),
        findByIds: jest.fn(),
    };

    // Trending reads the last week's engagement events; none by default, so
    // the recent-catalog fallback answers.
    let trendingRows: { _id: string; score: number }[] = [];
    const mockEventModel = {
        aggregate: jest.fn(() => ({ exec: () => Promise.resolve(trendingRows) })),
    };

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                RetrievalService,
                { provide: VectorSearchService, useValue: mockVectorSearchService },
                { provide: CatalogService, useValue: mockCatalogService },
                { provide: getModelToken(Event.name), useValue: mockEventModel },
            ],
        }).compile();

        service = module.get<RetrievalService>(RetrievalService);
    });

    afterEach(() => {
        jest.clearAllMocks();
        trendingRows = [];
    });

    it('should retrieve personalized candidates and dedupe trending', async () => {
        const vectorItem = { itemId: 'item1', name: 'Personalized' };
        const trendingItem1 = { itemId: 'item1', name: 'Personalized' }; // Duplicate
        const trendingItem2 = { itemId: 'item2', name: 'Trending' };

        mockVectorSearchService.search.mockResolvedValue([vectorItem]);
        mockCatalogService.findRecent.mockResolvedValue([trendingItem1, trendingItem2]);

        const result = await service.retrieveCandidatesForHomeFeed({
            userStyleVector: [0.1],
            limit: 5
        });

        expect(result.length).toBe(2);
        expect(result[0].itemId).toBe('item1');
        expect(result[1].itemId).toBe('item2');
    });

    it('should fail over to trending if vector search fails', async () => {
        mockVectorSearchService.search.mockRejectedValue(new Error('Atlas down'));
        mockCatalogService.findRecent.mockResolvedValue([{ itemId: 't1' }, { itemId: 't2' }]);

        const result = await service.retrieveCandidatesForHomeFeed({
            userStyleVector: [0.1],
            limit: 2
        });

        expect(result.length).toBe(2);
        expect(result[0].itemId).toBe('t1');
    });

    it('orders trending by engagement score when there are events', async () => {
        trendingRows = [{ _id: 'hot', score: 9 }, { _id: 'warm', score: 3 }, { _id: 'gone', score: 2 }];
        // The catalog answers in its own order and has lost one item.
        mockCatalogService.findByIds.mockResolvedValue([{ itemId: 'warm' }, { itemId: 'hot' }]);

        const result = await service.retrieveCandidatesForHomeFeed({ userStyleVector: null, limit: 5 });

        expect(result.map((r) => r.itemId)).toEqual(['hot', 'warm']);
        expect(mockCatalogService.findRecent).not.toHaveBeenCalled();
    });

    it('should use trending if no user vector', async () => {
        mockCatalogService.findRecent.mockResolvedValue([{ itemId: 't1' }]);

        const result = await service.retrieveCandidatesForHomeFeed({
            userStyleVector: null
        });

        expect(mockVectorSearchService.search).not.toHaveBeenCalled();
        expect(result.length).toBe(1);
    });
});
